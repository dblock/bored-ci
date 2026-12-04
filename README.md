<img src="assets/logo.svg" alt="bored-ci logo: a green tunnel with an orange task fanning out to three green workers" width="160">

# bored-ci

[![Test](https://github.com/dblock/bored-ci/actions/workflows/test.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/test.yml) [![Lint](https://github.com/dblock/bored-ci/actions/workflows/lint.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/lint.yml) [![Package](https://github.com/dblock/bored-ci/actions/workflows/package.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/package.yml) [![Coverage](https://coveralls.io/repos/github/dblock/bored-ci/badge.svg?branch=main)](https://coveralls.io/github/dblock/bored-ci?branch=main)

Distribute tests across GitHub Actions jobs from a queue, without any service outside GitHub Actions.

One coordinator job lists the tests, puts them in a [Valkey](https://valkey.io) queue that it runs in a container, and exposes it to the internet through a TCP tunnel, by default an `ssh` tunnel through [Pinggy](https://pinggy.io)'s free TCP tunnels, or [bore](https://github.com/ekzhang/bore). Worker jobs in the same workflow run find the queue through an artifact, take batches of tests until none are left, and run them. Fast workers take more batches, so the jobs finish at about the same time.

## Installation

There is nothing to install: reference `dblock/bored-ci/coordinator` and `dblock/bored-ci/worker` from a workflow, as below. They run on the runner's own Node.

## Usage

Add a coordinator job and a matrix of worker jobs to a workflow. They start together: workers wait for the coordinator to publish its queue.

```yaml
jobs:
  coordinator:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: dblock/bored-ci/coordinator@v0
        with:
          list: find spec -name '*_spec.rb'

  worker:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        worker: [1, 2, 3]
    steps:
      - uses: actions/checkout@v7
      - uses: ruby/setup-ruby@v1
        with:
          bundler-cache: true
      - uses: dblock/bored-ci/worker@v0
        with:
          run: bundle exec rspec
```

The `list` command prints one task per line, and the `run` command runs a batch of them, which are appended to it as arguments, so tasks can be test files for any test runner. A worker job fails when any of its tests fail; the coordinator job fails only when the tests could not all run, and writes a summary of every worker, failed test and flaky test to the run.

Other test runners take the same shape, with each worker job setting up its runtime first:

| Runner | `list`                         | `run`      |
| ------ | ------------------------------ | ---------- |
| Jest   | `npx jest --listTests`         | `npx jest` |
| pytest | `find tests -name 'test_*.py'` | `pytest`   |
| Go     | `go list ./...`                | `go test`  |

The coordinator needs a Linux runner with Docker, such as `ubuntu-latest`. The queue is reachable by anyone who learns its address while the run lasts and has no password, so do not run untrusted code or store secrets in it.

## Configuration

### Coordinator

| Input             | Default    | Description                                                                                                                                |
| ----------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `list`            |            | A bash command that prints the tasks to distribute, one per line. Required.                                                                |
| `workers`         |            | The number of worker jobs to wait for. Optional; see below.                                                                                |
| `batch-size`      | `4`        | The most tasks a worker takes and runs at once.                                                                                            |
| `retries`         | `0`        | How many times to retry a failed task. Retried tasks run one at a time; those that then pass are flaky.                                    |
| `timeout-minutes` | `30`       | How long to wait for every worker to finish.                                                                                               |
| `name`            | `bored-ci` | Names the queue, to run more than one coordinator in a workflow.                                                                           |
| `store`           | `valkey`   | The store that holds the queue, `valkey`, optionally with a tag of its image, such as `valkey:8.1`.                                        |
| `tunnel`          | `pinggy`   | How to expose the queue: `pinggy`, an `ssh` tunnel through Pinggy, or `bore`, optionally with a server, such as `bore://bore.example.com`. |

It sets the `endpoint` output to the public address of the queue and `tasks` to the number of tasks.

### Worker

| Input          | Default    | Description                                                                                                    |
| -------------- | ---------- | -------------------------------------------------------------------------------------------------------------- |
| `run`          |            | A bash command that runs a batch of tasks, given as arguments and in `BORED_CI_TASKS`, one per line. Required. |
| `wait-minutes` | `10`       | How long to wait for the coordinator to publish its queue.                                                     |
| `name`         | `bored-ci` | The name of the coordinator's queue.                                                                           |

It sets the `tasks` output to the number of tasks it ran.

Free Pinggy tunnels close after 60 minutes, so the coordinator warns when `timeout-minutes` is 60 or more; for longer runs, use a bore server you run, such as `tunnel: bore://bore.example.com`, since the public `bore.pub` server is often down.

A worker that stops sending heartbeats for 30 seconds, such as one that was cancelled, is lost: its unfinished tasks go back on the queue for the other workers. Re-running only failed jobs starts a new run attempt with a new queue, so re-run all jobs instead.

When the coordinator fails before it publishes the queue, such as when its tunnel cannot open, every worker fails at once with the coordinator's error instead of waiting `wait-minutes`. The coordinator succeeds once every task has a final result and every worker that started has finished, and a worker that starts after that exits successfully with nothing to run. When every worker that started is lost with tasks left, it waits for another worker until `timeout-minutes`; set `workers` to the size of the worker matrix to have it fail at once instead, though it then also waits for that many workers to start.

## Contributing

See [CONTRIBUTING](CONTRIBUTING.md), [DESIGN](DESIGN.md), [RELEASING](RELEASING.md), [SECURITY](SECURITY.md) and the [CHANGELOG](CHANGELOG.md).

## License

[MIT](LICENSE)
