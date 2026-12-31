# Failures

bored-ci keeps failed tests apart from an incomplete run. A worker job fails when tests that it ran failed, next to their output. The coordinator job fails only when coordination failed, so a red coordinator means that some tests did not run.

## Failed Tests

A worker with the `run` command reports the whole batch as passed or failed from the command's exit status, since bored-ci cannot tell which of the tasks in it failed. With `retries` at `0`, every task in a failed batch fails. A worker with the `serve` command reports each task, since its runner replies with the tasks that failed; every task in a batch fails only when the runner exits during the batch or replies with anything else, and the worker then restarts it for the next batch. Larger batches mark more tasks as failed for one failing test; the default `batch: auto` takes at most 10 tasks, and fewer near the end of the run.

With `retries` above `0`, each task of a failed batch is retried on its own, possibly on another worker, before any task not yet run. A task that then passes is flaky, and one that fails every retry fails. So `retries: 1` also finds which task in a failed batch failed, at the cost of marking the others in that batch as flaky.

A worker job fails when any task that it ran finally failed, and lists those tasks. A task that failed on one worker and then passed on another fails neither. The coordinator writes a job summary of every worker with its status and tasks, and of every failed and flaky task.

## Reproducing Failures

A test may fail only after another test that ran before it in the same process, or only in the order of a seed. So for each batch in which tasks failed, the worker log, the job summary and [`bored-ci status`](cli.md#status) give two commands: one that runs the batch alone, and one that runs everything that the batch's process ran before it, in order, and then the batch.

```sh
# The batch:
bundle exec rspec spec/billing_spec.rb 'spec/carts_spec.rb[1:2]' --seed 4321
# Everything that its process ran up to it:
bundle exec rspec spec/users_spec.rb spec/orders_spec.rb spec/billing_spec.rb 'spec/carts_spec.rb[1:2]' --seed 4321
```

The commands use the worker's `run` command, or the `run` command of the runner that `serve` names, followed by the tasks. With `serve: rspec` and `serve: minitest`, the adapter reports the seed that ordered each batch, and the runner's `reproduce` command passes it on, as `--seed` to RSpec, when it orders examples at random, and as `SEED` to Minitest, which also runs only the single tests that a batch named. A `serve` command that names no runner gets the tasks in order instead of commands. The arguments of a `serve` command, such as `serve: rspec --tag fast`, are not in the commands.

## Bail

With `bail` above `0`, workers stop taking tasks once that many tasks have failed after their retries. Workers finish the batches they are running, and the coordinator then fails with the number of tasks that did not run. Since the coordinator failed, re-running failed jobs runs every task again.

## Coordinator Fails to Start

When the coordinator fails before it publishes the queue, such as when the `list` command fails, Docker cannot start the store, or the tunnel cannot open, it publishes its error instead, and every worker fails at once with that error rather than waiting `wait` seconds. A worker that finds no coordinator at all, such as when their `name` inputs differ, fails after `wait` seconds. With `coordinator-job` set, it fails within about a minute of when that job ends without publishing anything, such as when it is cancelled.

## Lost Workers

Workers send a heartbeat every 10 seconds, which their `heartbeat` input sets. A worker that sends none within its lease, 30 seconds unless its `lease` input says otherwise, such as one that was cancelled or whose runner went away, is lost, with every [process](workers.md#processes) that it runs: the coordinator puts its unfinished tasks back at the front of the queue for the other workers, ignores any result that the lost worker reports later, and shows it as lost in the summary.

When every worker that started is lost with tasks left, the coordinator waits for another worker to start until `timeout`, which counts from when the queue's first worker started with `queue-wait`, then fails. With `workers` set, it fails as soon as that many workers are done or lost.

A lost worker's tasks come back, and run while another worker still takes tasks. By default every worker exits when it finds the queue empty, so no job lasts longer than its own tasks; when a worker is lost after the others exited, its tasks do not run, and the coordinator fails and says how many. The coordinator's [`standby`](configuration.md#coordinator) input keeps workers for those tasks: with `1`, the first worker that finds the queue empty while other workers still run tasks stands by, asking again every 2 seconds until every task has a final result, so it lasts as long as the slowest worker. When it stops asking for 6 seconds, because it took tasks that came back or was lost, the next worker to find the queue empty stands by. The number of workers keeps them all. A worker with a task of its own that is being retried waits whatever `standby` is, since it may run the task again and fails with it.

An [optional worker](workers.md#optional-workers), such as [one on a laptop](local-workers.md), may be lost without failing the run: its tasks come back like any lost worker's, and the coordinator does not count it among the workers that it waits for. It does not stand by. A task that finally fails on it fails the coordinator, since no worker job reports it.

## Late Workers

The coordinator succeeds once every task has a final result and every worker that started has finished. It then publishes that it is done, so a worker that starts later exits successfully with nothing to run and sets its `tasks` output to `0`. With `workers` set, the coordinator also waits for that many workers to start, and fails after `timeout` when fewer do.

## Timeouts

The coordinator fails when the workers have not finished within `timeout` seconds, saying how many workers finished and how many tasks completed. It then stops the tunnel, so workers that are still running lose the queue and fail. A worker that starts after that, for a queue that the coordinator never heard from, fails saying that the coordinator timed out. Free Pinggy tunnels close after 60 minutes whatever the `timeout`; see [Pinggy](tunnels/pinggy.md).

`timeout` counts from when the coordinator starts, so the time that workers wait for a runner is part of it. When runners are scarce, such as the few macOS jobs that an account runs at once, set `queue-wait`, in seconds, to how long the coordinator may wait for the first worker of each queue to start. With `queue-wait`, `timeout` counts for each queue from when its first worker starts, so a queue that waits for a runner still gets all of it, and a worker that hangs still fails the run after `timeout`. It does not cover the other workers of a queue: with `workers` set, a worker that starts later than `timeout` after the first can still fail the run.

The coordinator stops waiting for queues after `queue-wait` seconds. With `queues` set, it fails when it has not heard from that many queues, and a run takes at most `queue-wait` plus `timeout`. Queues that already started still get their `timeout`. The coordinator then refuses queues that ask, and workers that start later fail at once and say that `queue-wait` ran out. Without `queues`, `queue-wait` only bounds the wait for the first queue, and every queue that joins after that gets its own `timeout`, so a run can take longer. Without `queue-wait`, nothing changes.

The coordinator may be the one that waits for a runner, while workers that started before it give up after `wait` seconds. Set their `coordinator-job` input to the name of the coordinator's job, and give their job the `actions: read` permission:

```yaml
jobs:
  coordinator:
    name: Queue
    runs-on: ubuntu-latest
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 45
    permissions:
      actions: read
      contents: read
    steps:
      - uses: actions/checkout@v7
      - uses: dblock/bored-ci/worker@v0
        with:
          run: rspec
          coordinator-job: Queue
```

The name is the one that the run shows: the job's `name`, or else its id, and `caller / name` for a job of a reusable workflow. Workers ask GitHub about the job once a minute until they find the coordinator, and do not count the time that it is queued. A job that still needs another one is not queued yet, so that time counts. A worker holds its runner as it waits, for as long as its job's `timeout-minutes` allows, so set that too. When the token may not read the job, the worker warns, and all the time counts, as it does without `coordinator-job`.

## Running Jobs Again

Each run attempt has its own queue. Re-running only failed jobs does not re-run a coordinator that passed. Instead, workers wait `replay` seconds for a coordinator, then run the tasks that failed in the last attempt whose coordinator finished with their queue, in one batch and without a queue. After a coordinator that failed, which runs again, they wait `wait` seconds for it instead. Each worker replays every failed task, because the results do not say which worker ran which. Re-running all jobs runs the coordinator again, and workers join its queue if it publishes within `replay` seconds.

When the coordinator failed, re-running only the failed jobs runs it again. With [`queues`](configuration.md#coordinator) set, it then waits only for the queues that did not pass, since the jobs of the others do not run again. With 13 queues of which 12 passed, it waits for one. The latest attempt that ran a queue decides whether it passed. If a job of a queue that passed runs again, such as one whose runner was lost, the coordinator waits for that queue too. With `workers` set, a queue still needs that many workers, so re-run all jobs when only some jobs of a queue failed.

The coordinator cannot tell whether every job reruns, so it gives the other queues time to start before it finishes: `queue-wait` seconds if set, or else a minute. A queue that starts later can fail, so set `queue-wait` when runners are scarce. When the failed jobs rerun after that, such a queue replays the failed tasks of its last results from an earlier attempt, if every task in them ran. Otherwise only a rerun of all jobs gets it out: its worker waits `replay` seconds for a coordinator, then fails and says to re-run all jobs. When all jobs rerun and the coordinator takes longer than that to start, raise `replay`. A rerun of only the failed jobs keeps the coordinator running that long too. When the coordinator passed, it runs again with all jobs, so it waits for every queue. Without `queues`, the coordinator finishes with the workers that start.
