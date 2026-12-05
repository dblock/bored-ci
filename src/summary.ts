import type { Summary, TaskResult } from './queue.js';
import { slowestFirst, type Timings } from './timings.js';

const STATUS: Record<string, string> = {
  passed: '✅ passed',
  failed: '❌ failed',
  lost: '⚠️ lost',
  running: '⏳ running',
};

function duration(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function code(text: string): string {
  return `\`${text.replaceAll('`', "'")}\``;
}

// How many of the slowest tasks the summaries list; the results artifact holds every estimate.
const SLOWEST = 10;

function seconds(value: number): string {
  return `${value.toFixed(1)}s`;
}

function slowest(timings: Timings): string[] {
  return slowestFirst(Object.keys(timings.tasks), timings.tasks).slice(0, SLOWEST);
}

function timingsLine(timings: Timings): string {
  const count = Object.keys(timings.tasks).length;
  return `Each batch takes about ${seconds(timings.overhead)} beyond its tasks; the slowest of ${count} task(s) take:`;
}

function tasksWith(summary: Summary, result: TaskResult): string[] {
  return Object.entries(summary.results)
    .filter(([, value]) => value === result)
    .map(([task]) => task)
    .sort();
}

// Renders the coordinator's job summary as Markdown, with the timings that it learned, if any, under the name of the
// queue when the coordinator holds several, and with the settings of the queue, if given.
export function renderSummary(
  summary: Summary,
  total: number,
  timings?: Timings,
  name?: string,
  settings?: string,
): string {
  const lines = [name === undefined ? '## bored-ci' : `## bored-ci: ${name}`, ''];
  const failed = tasksWith(summary, 'failed');
  const flaky = tasksWith(summary, 'flaky');
  lines.push(
    `Ran ${total} task(s) on ${summary.workers.length} worker(s): ${failed.length} failed, ${flaky.length} flaky.`,
    '',
  );
  if (settings !== undefined) lines.push(`Settings: ${settings}.`, '');
  if (summary.workers.length > 0) {
    lines.push(
      '| Worker | Job | Runner | Tasks | Failed | Duration | Status |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const worker of summary.workers) {
      const workerFailed = worker.tasks.filter((task) => summary.results[task] === 'failed').length;
      const time = worker.finished === undefined ? '' : duration(worker.finished - worker.started);
      lines.push(
        `| ${worker.id} | ${worker.job} | ${worker.runner} | ${worker.tasks.length} | ${workerFailed} | ${time} | ${STATUS[worker.status] ?? worker.status} |`,
      );
    }
    lines.push('');
  }
  for (const [title, list] of [
    ['Failed', failed],
    ['Flaky', flaky],
  ] as const) {
    if (list.length === 0) continue;
    lines.push(`### ${title}`, '', ...list.map((task) => `- ${code(task)}`), '');
  }
  if (timings) {
    lines.push('### Timings', '', timingsLine(timings), '', '| Task | Estimate |', '| --- | --- |');
    lines.push(...slowest(timings).map((task) => `| ${code(task)} | ${seconds(timings.tasks[task]!)} |`), '');
  }
  return lines.join('\n');
}

// Renders a summary as plain text for a terminal, with the timings that the coordinator learned, if any.
export function renderText(summary: Summary, total: number, timings?: Timings): string {
  const failed = tasksWith(summary, 'failed');
  const flaky = tasksWith(summary, 'flaky');
  const lines = [
    `Ran ${total} task(s) on ${summary.workers.length} worker(s): ${failed.length} failed, ${flaky.length} flaky.`,
  ];
  for (const worker of summary.workers) {
    const workerFailed = worker.tasks.filter((task) => summary.results[task] === 'failed').length;
    const time = worker.finished === undefined ? '' : ` in ${duration(worker.finished - worker.started)}`;
    lines.push(
      `  ${worker.runner} (${worker.job}): ${worker.tasks.length} task(s), ${workerFailed} failed${time}, ${worker.status}.`,
    );
  }
  for (const [title, list] of [
    ['Failed', failed],
    ['Flaky', flaky],
  ] as const) {
    if (list.length > 0) lines.push(`${title}:`, ...list.map((task) => `  ${task}`));
  }
  if (timings) {
    lines.push(timingsLine(timings), ...slowest(timings).map((task) => `  ${seconds(timings.tasks[task]!)} ${task}`));
  }
  return `${lines.join('\n')}\n`;
}
