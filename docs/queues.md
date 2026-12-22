# Several Queues

A workflow that runs the same tests in several groups of workers, such as one for each operating system, needs only one coordinator. Each [worker](configuration.md#worker) names its group in `queue`, and the coordinator fills a queue with every task for each group that asks, in one store, having listed the tasks once.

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

- [`queues`](configuration.md#coordinator) is how many queues the coordinator waits for, so that it does not finish while the runners of one group are still starting. When jobs [run again](failures.md#running-jobs-again), it may wait for fewer. A worker that names one queue too many fails at once, with the queues that the coordinator has.
- Without `queues`, the coordinator finishes when every queue it has heard from is done. Workers that ask for another queue after that fail, and say to set `queues`, rather than pass without running anything. When the coordinator instead timed out before it heard from every queue that `queues` says, such workers say that it timed out, and to raise its `timeout` or run the workflow again.
- The coordinator's other inputs apply to each queue: `workers` is the number of workers of one queue, and so is a worker's [`jobs`](workers.md#workers), which is otherwise the size of the whole matrix. Without `queue-wait`, `timeout` is for all of them together. With it, `timeout` is for each queue, from when its first worker joins, and `queue-wait` is how long the coordinator waits for the first worker of each of the `queues` that it expects, or of the first queue when `queues` is not set.
- Each queue has its own section in the summary, its own [timings](../DESIGN.md#timings), and its own results, which [`bored-ci status`](cli.md#status) prints with `--queue`.

## Settings of a Queue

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
- `processes` is not one of them: each worker sets [its own](workers.md#processes), whether or not it names a queue.
- The summary of each queue says what it ran with.
