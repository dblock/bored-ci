import type { Summary, TaskResult } from './queue.js';
import { reproductions } from './reproduce.js';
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

// What every rendering of a summary says: the line that counts the tasks, the lists of failed and flaky tasks that are
// not empty, for each worker how many of its tasks failed and how long it ran, once it finished, and for each batch in
// which tasks failed, the lines that run it again.
function outline(summary: Summary, total: number) {
  const failed = tasksWith(summary, 'failed');
  const flaky = tasksWith(summary, 'flaky');
  const lists: [string, string[]][] = [
    ['Failed', failed],
    ['Flaky', flaky],
  ];
  return {
    counts: `Ran ${total} task(s) on ${summary.workers.length} worker(s): ${failed.length} failed, ${flaky.length} flaky.`,
    lists: lists.filter(([, list]) => list.length > 0),
    workers: summary.workers.map((worker) => ({
      worker,
      failed: worker.tasks.filter((task) => summary.results[task] === 'failed').length,
      time: worker.finished === undefined ? undefined : duration(worker.finished - worker.started),
    })),
    reproduce: summary.workers.flatMap((worker) =>
      reproductions(worker.reproduction ?? {}, worker.batches ?? []).map(({ process, lines }) => ({
        worker,
        process: worker.processes === undefined ? '' : `, process ${process}`,
        lines,
      })),
    ),
  };
}

// The job of a worker, with the operating system that it says it runs on, such as work (macOS).
function jobOf(worker: { job: string; os?: string }): string {
  return worker.os === undefined ? worker.job : `${worker.job} (${worker.os})`;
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
  const { counts, lists, workers, reproduce } = outline(summary, total);
  const lines = [name === undefined ? '## bored-ci' : `## bored-ci: ${name}`, '', counts, ''];
  if (settings !== undefined) lines.push(`Settings: ${settings}.`, '');
  if (workers.length > 0) {
    // Only a queue in which a worker ran several processes says how many each ran.
    const several = workers.some(({ worker }) => worker.processes !== undefined);
    lines.push(
      `| Worker | Job | Runner |${several ? ' Processes |' : ''} Tasks | Failed | Duration | Status |`,
      `| --- | --- | --- |${several ? ' --- |' : ''} --- | --- | --- | --- |`,
    );
    for (const { worker, failed, time = '' } of workers) {
      const processes = several ? ` ${worker.processes ?? 1} |` : '';
      lines.push(
        `| ${worker.id} | ${jobOf(worker)} | ${worker.runner} |${processes} ${worker.tasks.length} | ${failed} | ${time} | ${STATUS[worker.status] ?? worker.status}${worker.optional ? ' (optional)' : ''} |`,
      );
    }
    lines.push('');
  }
  for (const [title, list] of lists) {
    lines.push(`### ${title}`, '', ...list.map((task) => `- ${code(task)}`), '');
  }
  if (reproduce.length > 0) {
    lines.push('### Reproduce', '');
    for (const { worker, process, lines: commands } of reproduce) {
      lines.push(`Worker ${worker.id}${process}:`, '', '```sh', ...commands, '```', '');
    }
  }
  if (timings) {
    lines.push('### Timings', '', timingsLine(timings), '', '| Task | Estimate |', '| --- | --- |');
    lines.push(...slowest(timings).map((task) => `| ${code(task)} | ${seconds(timings.tasks[task]!)} |`), '');
  }
  return lines.join('\n');
}

// Renders a summary as plain text for a terminal, with the timings that the coordinator learned, if any.
export function renderText(summary: Summary, total: number, timings?: Timings): string {
  const { counts, lists, workers, reproduce } = outline(summary, total);
  const lines = [counts];
  for (const { worker, failed, time } of workers) {
    const processes = worker.processes === undefined ? '' : ` in ${worker.processes} processes`;
    lines.push(
      `  ${worker.runner} (${jobOf(worker)}): ${worker.tasks.length} task(s)${processes}, ${failed} failed${time === undefined ? '' : ` in ${time}`}, ${worker.status}${worker.optional ? ' (optional)' : ''}.`,
    );
  }
  for (const [title, list] of lists) lines.push(`${title}:`, ...list.map((task) => `  ${task}`));
  if (reproduce.length > 0) lines.push('Reproduce:');
  for (const { worker, process, lines: commands } of reproduce) {
    lines.push(`  ${worker.runner} (${worker.job})${process}:`, ...commands.map((line) => `    ${line}`));
  }
  if (timings) {
    lines.push(timingsLine(timings), ...slowest(timings).map((task) => `  ${seconds(timings.tasks[task]!)} ${task}`));
  }
  return `${lines.join('\n')}\n`;
}
