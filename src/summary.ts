import type { Summary, TaskResult } from './queue.js';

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

function tasksWith(summary: Summary, result: TaskResult): string[] {
  return Object.entries(summary.results)
    .filter(([, value]) => value === result)
    .map(([task]) => task)
    .sort();
}

// Renders the coordinator's job summary as Markdown.
export function renderSummary(summary: Summary, total: number): string {
  const lines = [`## bored-ci`, ''];
  const failed = tasksWith(summary, 'failed');
  const flaky = tasksWith(summary, 'flaky');
  lines.push(
    `Ran ${total} task(s) on ${summary.workers.length} worker(s): ${failed.length} failed, ${flaky.length} flaky.`,
    '',
  );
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
  return lines.join('\n');
}

// Renders a summary as plain text for a terminal.
export function renderText(summary: Summary, total: number): string {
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
  return `${lines.join('\n')}\n`;
}
