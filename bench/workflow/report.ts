// Reports where the workflow benchmark spent its time, as Markdown: the wall time of its coordinator and worker jobs
// against the time that its tasks need, and what filled the difference. It reads the jobs of the run from the GitHub
// API and the results that the coordinator published.
//
// Usage: node bench/workflow/report.ts <results.json>, with GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT,
// GITHUB_TOKEN, TASK_SECONDS and BENCHMARK_JOBS, the prefix of the names of the benchmark's jobs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Results } from '../../src/endpoint.ts';

export interface Step {
  name: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface Job {
  name: string;
  created_at: string;
  started_at: string;
  completed_at: string | null;
  steps?: Step[];
}

export interface Input {
  jobs: Job[];
  results: Results;
  // The seconds that each task takes.
  taskSeconds: number;
}

// The steps that run the coordinator and worker actions in the benchmark's jobs.
const ACTIONS = ['Coordinate', 'Work'];

const at = (time: string | null | undefined): number => (time ? Date.parse(time) : NaN);
const seconds = (ms: number): string => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : '');
const table = (head: string[], rows: string[][]): string[] => [
  `| ${head.join(' | ')} |`,
  `| ${head.map(() => '---').join(' | ')} |`,
  ...rows.map((row) => `| ${row.join(' | ')} |`),
  '',
];

export function report({ jobs, results, taskSeconds }: Input): string {
  const start = Math.min(...jobs.map((job) => at(job.created_at)));
  const end = Math.max(...jobs.map((job) => at(job.completed_at)));
  const workers = results.workers.length;
  const tests = results.total * taskSeconds * 1000;
  const ideal = workers > 0 ? tests / workers : NaN;
  const wall = end - start;
  const lines = [
    '## Workflow Benchmark',
    '',
    `${results.total} task(s) of ${taskSeconds}s on ${workers} worker(s), from the creation of the first job to the completion of the last.`,
    '',
    ...table(
      ['', 'Time'],
      [
        ['Wall time', seconds(wall)],
        ['Tasks, split evenly', seconds(ideal)],
        ['Overhead', seconds(wall - ideal)],
      ],
    ),
  ];

  // What happened when, in seconds since the first job was created.
  const action = (job: Job): Step | undefined => job.steps?.find((step) => ACTIONS.includes(step.name));
  const events: [string, number][] = [];
  for (const job of jobs) {
    events.push([`${job.name}: job started`, at(job.started_at)]);
    events.push([`${job.name}: action started`, at(action(job)?.started_at)]);
    events.push([`${job.name}: action finished`, at(action(job)?.completed_at)]);
    events.push([`${job.name}: job finished`, at(job.completed_at)]);
  }
  for (const phase of results.phases ?? []) events.push([`Coordinator: ${phase.name} done`, phase.finished]);
  for (const worker of results.workers) {
    events.push([`Worker ${worker.id}: registered`, worker.started]);
    if (worker.finished !== undefined) events.push([`Worker ${worker.id}: finished`, worker.finished]);
  }
  const timeline = events.filter(([, time]) => Number.isFinite(time)).sort((a, b) => a[1] - b[1]);
  lines.push(
    '### Timeline',
    '',
    ...table(
      ['Event', 'At'],
      timeline.map(([name, time]) => [name, seconds(time - start)]),
    ),
  );

  lines.push(
    '### Jobs',
    '',
    'How long each job waited for a runner, ran steps before the action, ran the action, and ran steps after it.',
    '',
    ...table(
      ['Job', 'Queued', 'Before', 'Action', 'After'],
      jobs.map((job) => {
        const step = action(job);
        return [
          job.name,
          seconds(at(job.started_at) - at(job.created_at)),
          seconds(at(step?.started_at) - at(job.started_at)),
          seconds(at(step?.completed_at) - at(step?.started_at)),
          seconds(at(job.completed_at) - at(step?.completed_at)),
        ];
      }),
    ),
  );

  if (results.phases?.length) {
    lines.push(
      '### Coordinator',
      '',
      ...table(
        ['Phase', 'Time'],
        results.phases.map((phase) => [phase.name, seconds(phase.finished - phase.started)]),
      ),
    );
  }

  const published = results.phases?.find((phase) => phase.name === 'publish')?.finished ?? NaN;
  lines.push(
    '### Workers',
    '',
    'How long after the coordinator published its endpoint each worker registered, how long it then ran, and how much of that it spent on batches.',
    '',
    ...table(
      ['Worker', 'Runner', 'Registered After', 'Ran', 'Busy', 'Idle', 'Tasks'],
      results.workers.map((worker) => {
        const ran = (worker.finished ?? NaN) - worker.started;
        const busy = (results.busy?.[worker.id] ?? NaN) * 1000;
        return [
          worker.id,
          worker.runner,
          seconds(worker.started - published),
          seconds(ran),
          seconds(busy),
          seconds(ran - busy),
          String(worker.tasks.length),
        ];
      }),
    ),
  );
  return lines.join('\n');
}

async function main(): Promise<void> {
  const [path] = process.argv.slice(2);
  if (!path) throw new Error('Usage: node bench/workflow/report.ts <results.json>');
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT = '1', GITHUB_TOKEN, BENCHMARK_JOBS = '' } = process.env;
  const url = `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs?per_page=100`;
  const response = await fetch(url, {
    headers: {
      accept: 'application/vnd.github+json',
      ...(GITHUB_TOKEN ? { authorization: `Bearer ${GITHUB_TOKEN}` } : {}),
    },
  });
  if (!response.ok) throw new Error(`Could not list the jobs of the run: ${response.status} ${await response.text()}`);
  const { jobs } = (await response.json()) as { jobs: Job[] };
  console.log(
    report({
      jobs: jobs.filter((job) => job.name.startsWith(BENCHMARK_JOBS) && job.completed_at !== null),
      results: JSON.parse(readFileSync(path, 'utf8')) as Results,
      taskSeconds: Number(process.env.TASK_SECONDS ?? '1'),
    }),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
