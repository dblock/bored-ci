import * as core from '@actions/core';
import { connect, message, waitForPing } from '../client.js';
import { runTasks } from '../commands.js';
import { discoverEndpoint } from '../endpoint.js';
import { parseInteger, parseName } from '../inputs.js';
import { Queue } from '../queue.js';
import { work } from '../worker.js';

async function main(): Promise<void> {
  const name = parseName(core.getInput('name'));
  const run = core.getInput('run', { required: true });
  const waitMinutes = parseInteger('wait-minutes', core.getInput('wait-minutes'), 1);

  const endpoint = await discoverEndpoint(name, waitMinutes * 60_000, 5_000, core.info);
  core.info(`Connecting to the coordinator at ${endpoint.host}:${endpoint.port}.`);
  const client = connect(endpoint);
  try {
    await waitForPing(client, 60_000);
    const result = await work(new Queue(client, name), {
      info: { job: process.env.GITHUB_JOB ?? '', runner: process.env.RUNNER_NAME ?? '' },
      run: (tasks) => core.group(tasks.join(' '), () => runTasks(run, tasks)),
      heartbeatSeconds: 30,
      heartbeatIntervalMs: 10_000,
      pollMs: 2_000,
      log: core.info,
    });
    core.setOutput('tasks', result.tasks.length);
    core.info(`Worker ${result.id} ran ${result.tasks.length} task(s).`);
    if (result.failed.length > 0) {
      core.setFailed(`${result.failed.length} task(s) failed: ${result.failed.join(', ')}.`);
    }
  } finally {
    client.disconnect();
  }
}

main().catch((error: unknown) => core.setFailed(message(error)));
