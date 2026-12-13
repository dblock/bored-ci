# Workers and Processes

A worker is a job that takes batches of tasks from the queue until none are left. More workers finish sooner, and so do more processes in each worker; this page is about choosing how many of each. The inputs are in [Configuration](configuration.md#worker).

## Workers

The workers are the jobs of a matrix, and each entry is one worker:

```yaml
worker:
  runs-on: ubuntu-latest
  strategy:
    matrix:
      entry:
        - { worker: 1 }
        - { worker: 2 }
        - { worker: 3 }
  steps:
    - uses: actions/checkout@v7
    - uses: dblock/bored-ci/worker@v0
      with:
        run: rspec
```

To add a worker, add an entry. Nothing else says how many there are: each worker reports the size of its matrix, which is the default of its `jobs` input, and [`auto` and `time` batches](configuration.md#coordinator) count that many workers from the start, so that the first to start does not take more than its share.

Three inputs change who counts:

- The worker's `jobs` is the number of worker jobs when the matrix holds something else too, such as the workers of [several queues](queues.md).
- The coordinator's `workers` makes it wait for that many workers to start, and fail as soon as they are all done or lost with tasks left, rather than wait for another until `timeout`. See [Lost Workers](failures.md#lost-workers) and [Late Workers](failures.md#late-workers).
- The coordinator's `standby` keeps that many idle workers until the others are done, to run the tasks of a worker that is lost. See [Lost Workers](failures.md#lost-workers).

## Optional Workers

An optional worker helps a run without being part of it. [`bored-ci work`](local-workers.md) is one: it takes batches on a laptop while the run lasts. It registers with the optional flag, which changes what the coordinator counts:

- It counts toward neither the workers that the coordinator waits for nor the number in `workers`. The coordinator stops once the workers that the run depends on are done, and tells optional workers that it is done through the same marker that late workers read.
- Losing it never fails the run. Its tasks go back to the queue when its lease ends, like those of any lost worker, and the summary shows it as lost.
- It never stands by. When the queue is empty, it stops and leaves tasks that come back to the others, and it takes no place among the `standby` workers.
- It shows as `optional` in the summary and in `bored-ci status`.
- It shrinks batches slightly while it runs, since `auto` and `time` batches count the processes that run, and it does not reduce the workers that they expect when it finishes.
- When it is the only worker that has registered, the coordinator does not stop, so a laptop that drains the queue before the first job starts cannot end the run. The jobs still start, find nothing to run and pass.
- Tasks that finally fail on it fail the coordinator, since no job reports them: the job of a worker that the run depends on fails for its own tasks alone. The coordinator names the tasks.

Keep `standby` set when an optional worker may take tasks that it cannot finish. With `standby: 1` and `workers: 3`, a laptop that takes a batch and goes to sleep leaves the batch in flight until its lease ends. A worker that the run depends on stands by when it finds the queue empty, and runs the batch when it comes back, so the run still completes. Without `standby`, every job may already have exited by then, and the coordinator fails with the number of tasks that did not run. Shorten the worker's `lease` to get the tasks back sooner.

[`bored-ci list`](cli.md#list) estimates the batches that a number of workers would take, and [`bored-ci run`](cli.md#run) runs them on local workers, before a workflow does.

## Processes

A worker runs one batch at a time, which leaves the other cores of its runner idle unless the tests use them. With `processes`, it starts its `run` or `serve` command that many times at once, and each process takes batches from the queue on its own:

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    serve: rspec
    processes: auto
```

`processes` is a number, or `auto` for one fewer than the cores of the runner, and at least one, which leaves a core for the worker and for whatever the tests start. [GitHub's runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) for public repositories have 4 cores on Linux and Windows and 3 on macOS, so `auto` is 3 and 2 there; a runner with 2 cores gets one process, as without the input.

The job is still one worker:

- `workers`, `jobs` and `standby` count jobs, and so does the summary, which shows the processes of each worker that has several.
- `auto` and `time` batches count each process, since each takes batches: one worker with 3 processes gets the batches of 3 workers.
- A worker that is [lost](failures.md#lost-workers) is lost with all its processes, and the batches of each go back to the queue.
- Each worker sets its own `processes`; the workers of a queue need not agree.

### Workers or Processes

Both run more tests at once. They differ in what they cost:

|                 | Another Worker                                       | Another Process                                    |
| --------------- | ---------------------------------------------------- | -------------------------------------------------- |
| Start-up        | Its own checkout, setup and dependencies, each time. | None but the start of the test runner.             |
| Cores           | Those of another runner.                             | Those of the same runner, which the tests may use. |
| Memory          | That of another runner.                              | Shared, which matters with JRuby or on Windows.    |
| Concurrent jobs | One more of the account's limit, such as 5 on macOS. | None.                                              |
| Isolation       | Tests share nothing.                                 | Tests share ports, files and databases; see below. |

So start with processes for a suite whose jobs spend much of their time on setup, or where jobs are scarce, and add workers when one runner's cores are used up. They combine: 2 workers with 3 processes each take batches like 6 workers.

### Telling Processes Apart

Tests that listen on a port, write to a directory or use a database collide when several processes run them at once on one runner. Each process gets two variables to keep them apart:

| Variable             | Value                                            |
| -------------------- | ------------------------------------------------ |
| `BORED_CI_PROCESS`   | The number of the process, from `1`.             |
| `BORED_CI_PROCESSES` | How many processes the worker runs, such as `3`. |

Both are set with one process too. With more than one, each also gets `TEST_ENV_NUMBER` as [parallel_tests](https://github.com/grosser/parallel_tests) sets it, empty for the first process and then `2`, `3` and so on, unless the job sets it itself. A project that is set up for parallel_tests therefore needs no change, such as a Rails application with a database for each process:

```yaml
test:
  database: app_test<%= ENV['TEST_ENV_NUMBER'] %>
```

The databases still have to exist before the worker starts, as with parallel_tests.

### Output

With several processes, the log has every line as it is printed, with its process in front, in place of a group for each batch:

```text
[1] Running spec/models/user_spec.rb spec/models/order_spec.rb.
[2] Running spec/requests/orders_spec.rb.
[2] ..........
[1] .....F
[1] 1 task(s) failed: spec/models/order_spec.rb.
```

Workflow commands, such as `::error::`, are passed on as they are, so annotations still work. The processes of a `run` command read nothing from standard input.

### What Changes With Several Processes

- Tests that run at once take longer each, so the [timings](../DESIGN.md#timings) that the coordinator remembers are of that runner under that load. They stay comparable as long as the workers of a queue keep their `processes`.
- A [`serve`](../DESIGN.md#serve) command starts once in each process, so whatever it runs once for the suite, such as RSpec's `before(:suite)` hooks, runs once in each.
- A [custom runner](runners/custom.md) needs nothing more: its commands are started once for each process.
