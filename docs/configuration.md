# Configuration

- [Coordinator](#coordinator)
- [Worker](#worker)
- [One Action](#one-action)
- [How It Works](#how-it-works)

## Coordinator

`dblock/bored-ci/coordinator@v0` lists the tasks and holds the queue. It needs a Linux runner with Docker, such as `ubuntu-latest`.

| Input     | Default    | Description                                                                                                                                                                                                                                                                                |
| --------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `list`    |            | Required. What to queue: `files` for test files, `tests` for single tests, or a bash command that prints one task per line. In a project with several test runners, name one, as in `minitest:tests`.                                                                                      |
| `runner`  |            | The file of a [custom runner](runners/custom.md).                                                                                                                                                                                                                                          |
| `workers` |            | The number of worker jobs. Workers report the size of their matrix, so set it only to make the coordinator wait for that many workers, and fail at once when all of them are lost with tasks left; see [Lost Workers](failures.md#lost-workers).                                           |
| `batch`   | `auto`     | How many tasks a worker takes at once. `auto` shrinks batches from 10 tasks to one as the queue empties, so that workers finish together. `time` sizes batches by how long their tasks took in earlier runs. `auto:20` and `time:20` raise the largest batch, and a number fixes the size. |
| `timings` | `true`     | Remember how long tasks took, in the Actions cache, to run the slowest first and to size batches. `false` turns it off, and another value replaces the `bored-ci-timings` prefix of the cache key. See [Design](../DESIGN.md#timings).                                                     |
| `retries` | `0`        | How many times to retry a failed task. A task that then passes is flaky.                                                                                                                                                                                                                   |
| `bail`    | `0`        | Stop after this many tasks fail; `0` runs every task. See [Bail](failures.md#bail).                                                                                                                                                                                                        |
| `standby` | `0`        | How many idle workers stay to pick up the tasks of a worker that is lost; `0` lets every worker exit when the queue is empty. See [Lost Workers](failures.md#lost-workers).                                                                                                                |
| `timeout` | `1800`     | How long to wait for the workers to finish, in seconds.                                                                                                                                                                                                                                    |
| `name`    | `bored-ci` | Names the coordinator, to run more than one in a workflow; its workers take the same `name`. With `id`, it is only a label in the summary.                                                                                                                                                 |
| `id`      | the `name` | The id by which workers find the coordinator, with their `coordinator` input.                                                                                                                                                                                                              |
| `queues`  |            | The number of queues to wait for, when workers name their queues. See [Several Queues](#several-queues).                                                                                                                                                                                   |
| `store`   | `valkey`   | The store that holds the queue, [`valkey`](stores/valkey.md), optionally with an image tag, such as `valkey:8.1`, or another image, such as `valkey=ghcr.io/valkey-io/valkey:9.2`.                                                                                                         |
| `tunnel`  | `pinggy`   | How workers reach the queue: [`pinggy`](tunnels/pinggy.md) or [`bore`](tunnels/bore.md), optionally with a server, such as `bore://bore.example.com`.                                                                                                                                      |
| `auth`    | `oidc`     | `oidc` admits only jobs of the same run, and needs the `id-token: write` permission; `none` leaves the queue open. See [Security](security.md).                                                                                                                                            |

It sets the `endpoint` output to the public address of the queue and `tasks` to the number of tasks.

## Worker

`dblock/bored-ci/worker@v0` runs tasks from the queue.

| Input         | Default     | Description                                                                                                                                                                                                                   |
| ------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`         |             | A bash command that runs a batch of tasks, given as arguments and in `BORED_CI_TASKS`, one per line, or the name of a test runner: `rspec`, `minitest`, `jest`, `vitest`, `pytest`, `go` or `cargo`.                          |
| `serve`       |             | Instead of `run`, starts the test runner once and gives it every batch: `rspec`, `minitest`, `jest` or `vitest`, or a bash command that speaks the [serve protocol](../DESIGN.md#serve), on Linux, macOS and Windows runners. |
| `runner`      |             | The file of a [custom runner](runners/custom.md), as in the coordinator.                                                                                                                                                      |
| `name`        | `bored-ci`  | The `name` of the coordinator.                                                                                                                                                                                                |
| `coordinator` | the `name`  | The `id` of the coordinator.                                                                                                                                                                                                  |
| `queue`       |             | The queue to take tasks from, for a group of workers that runs every task. See [Several Queues](#several-queues).                                                                                                             |
| `wait`        | `600`       | How long to wait for the coordinator, in seconds.                                                                                                                                                                             |
| `replay`      | `60`        | When re-running only failed jobs, how long to wait for a coordinator before running the failed tasks again, in seconds; see [Running Jobs Again](failures.md#running-jobs-again).                                             |
| `processes`   | `1`         | In how many processes the worker runs its command at once: a number, or `auto` for one fewer than the cores of the runner. See [Several Processes](#several-processes).                                                       |
| `workers`     |             | The number of workers of the worker's `queue`, in place of the coordinator's `workers` for that queue. See [Several Queues](#several-queues).                                                                                 |
| `batch`       |             | The `batch` of the worker's `queue`, in place of the coordinator's.                                                                                                                                                           |
| `retries`     |             | The `retries` of the worker's `queue`, in place of the coordinator's.                                                                                                                                                         |
| `bail`        |             | The `bail` of the worker's `queue`, in place of the coordinator's.                                                                                                                                                            |
| `standby`     |             | The `standby` of the worker's `queue`, in place of the coordinator's.                                                                                                                                                         |
| `jobs`        | matrix size | The number of worker jobs. Set it only when the jobs of the matrix are not exactly the workers of the queue.                                                                                                                  |

It sets the `tasks` output to the number of tasks it ran.

`list` and `run` also take a bash command, for any test runner: `list` prints one task per line, and `run` gets a batch of tasks as arguments.

## Several Processes

A worker runs one batch at a time, which leaves the other cores of its runner idle unless the tests use them. With `processes`, it starts its `run` or `serve` command that many times at once, and each takes batches from the queue on its own, so one job does the work of several without the time that each more job spends on checkout and setup.

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    serve: rspec
    processes: auto
```

`auto` is one fewer than the cores of the runner, and at least one: 3 on GitHub's Linux and Windows runners and 2 on its macOS ones. The job is still one worker: `workers`, `standby` and the summary count jobs, auto and time batches count each of its processes, and when its runner is lost the batches of all its processes are requeued.

Each process gets its number in `BORED_CI_PROCESS`, from 1, and how many there are in `BORED_CI_PROCESSES`, for tests that would otherwise share a port, a directory or a database. With more than one, each also gets `TEST_ENV_NUMBER` as [parallel_tests](https://github.com/grosser/parallel_tests) sets it, empty for the first process and then `2`, `3` and so on, unless the job sets it itself. The processes read nothing from standard input, and the log has every line as it is printed, with its process in front, such as `[2]`, in place of a group for each batch.

Tests that are run at once take longer each, so [timings](#coordinator) learned with several processes are of that runner under that load. A `serve` command starts in each process, so hooks that run once for the suite run once in each.

## Several Queues

A workflow that runs the same tests in several groups of workers, such as one for each operating system, needs only one coordinator. Each worker names its group in `queue`, and the coordinator fills a queue with every task for each group that asks, in one store behind one tunnel, having listed the tasks once.

```yaml
jobs:
  coordinator:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: dblock/bored-ci/coordinator@v0
        with:
          list: files
          queues: 2

  worker:
    runs-on: ${{ matrix.entry.os }}
    strategy:
      matrix:
        entry:
          - { os: ubuntu-latest, worker: 1 }
          - { os: ubuntu-latest, worker: 2 }
          - { os: windows-latest, worker: 1 }
          - { os: windows-latest, worker: 2 }
    steps:
      - uses: actions/checkout@v7
      - uses: dblock/bored-ci/worker@v0
        with:
          queue: ${{ matrix.entry.os }}
          jobs: 2
          run: rspec
```

- `queues` is how many queues the coordinator waits for, so that it does not finish while the runners of one group are still starting. A worker that names one queue too many fails at once, with the queues that the coordinator has.
- Without `queues`, the coordinator finishes when every queue it has heard from is done. Workers that ask for another queue after that fail, and say to set `queues`, rather than pass without running anything.
- The coordinator's other inputs apply to each queue: `workers` is the number of workers of one queue, and so is a worker's `jobs`, which is otherwise the size of the whole matrix. `timeout` is for all of them together.
- Each queue has its own section in the summary, its own [timings](../DESIGN.md#timings), and its own results, which `bored-ci status` prints with `--queue`.

### Settings of a Queue

Queues that differ, such as one with slow tests that needs more workers and smaller batches, set `workers`, `batch`, `retries`, `bail` and `standby` on their workers. Each takes the place of the coordinator's input of the same name for that queue alone, and a queue whose workers leave one out takes the coordinator's.

```yaml
worker:
  runs-on: ${{ matrix.entry.os }}
  strategy:
    matrix:
      entry:
        - { os: ubuntu-latest, worker: 1, workers: 3, batch: 'auto:5' }
        - { os: ubuntu-latest, worker: 2, workers: 3, batch: 'auto:5' }
        - { os: ubuntu-latest, worker: 3, workers: 3, batch: 'auto:5' }
        - { os: windows-latest, worker: 1, workers: 1, batch: 20 }
  steps:
    - uses: actions/checkout@v7
    - uses: dblock/bored-ci/worker@v0
      with:
        queue: ${{ matrix.entry.os }}
        workers: ${{ matrix.entry.workers }}
        batch: ${{ matrix.entry.batch }}
        run: rspec
```

- The coordinator fills a queue when its first worker asks, with that worker's settings, so every worker of a queue gives the same ones. A worker that gives others fails at once, without running a task, and says which input differs.
- `workers` is how many workers the coordinator waits for in that queue, and what `auto` and `time` batches count from the start, in place of `jobs`.
- These inputs need `queue`: a worker that names no queue fails with them, since the coordinator fills its one queue before any worker starts. Set them on the coordinator instead.
- The summary of each queue says what it ran with.

## One Action

`dblock/bored-ci@v0` is both actions in one: with `list` it is the coordinator, and with `run` or `serve` it is a worker. It takes the inputs of both.

```yaml
- uses: dblock/bored-ci@v0
  with:
    list: files
```

## How It Works

The coordinator runs the queue in a [Valkey](stores/valkey.md) container and opens a public TCP tunnel to it, with [Pinggy](tunnels/pinggy.md) by default or [bore](tunnels/bore.md). It then uploads a small workflow artifact with the tunnel's address. Workers start at the same time as the coordinator, wait for that artifact, and connect. See [Design](../DESIGN.md) for the details.
