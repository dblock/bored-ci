# bored-ci

[![Test](https://github.com/dblock/bored-ci/actions/workflows/test.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/test.yml)
[![Lint](https://github.com/dblock/bored-ci/actions/workflows/lint.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/lint.yml)
[![Package](https://github.com/dblock/bored-ci/actions/workflows/package.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/package.yml)

Distribute tests across GitHub Actions jobs from a queue, without any service outside GitHub Actions.

One coordinator job lists the tests, puts them in a [Valkey](https://valkey.io) queue that it runs in a container, and exposes it to the internet through a TCP tunnel, by default an `ssh` tunnel through [Pinggy](https://pinggy.io)'s free TCP tunnels, or [bore](https://github.com/ekzhang/bore). Worker jobs in the same workflow run find the queue through an artifact, take batches of tests until none are left, and run them. Fast workers take more batches, so the jobs finish at about the same time.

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
          workers: 3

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

The coordinator needs a Linux runner with Docker, such as `ubuntu-latest`. The queue is reachable by anyone who learns its address while the run lasts and has no password, so do not run untrusted code or store secrets in it.

## Configuration

### Coordinator

| Input             | Default             | Description                                                                                             |
| ----------------- | ------------------- | ------------------------------------------------------------------------------------------------------- |
| `list`            |                     | A bash command that prints the tasks to distribute, one per line. Required.                             |
| `workers`         |                     | The number of worker jobs to wait for, which must match the size of the worker matrix. Required.        |
| `batch-size`      | `4`                 | The most tasks a worker takes and runs at once.                                                         |
| `retries`         | `0`                 | How many times to retry a failed task. Retried tasks run one at a time; those that then pass are flaky. |
| `timeout-minutes` | `30`                | How long to wait for every worker to finish.                                                            |
| `name`            | `bored-ci`          | Names the queue, to run more than one coordinator in a workflow.                                        |
| `image`           | `valkey/valkey:9.2` | The Valkey image, or any image that speaks the Redis protocol.                                          |
| `port`            | `6379`              | The port that the image listens on.                                                                     |
| `tunnel`          | `pinggy`            | How to expose the queue: `pinggy`, an `ssh` tunnel through Pinggy, or `bore`.                           |
| `pinggy-server`   | `a.pinggy.io`       | The Pinggy server to tunnel through.                                                                    |
| `bore-version`    | `0.6.0`             | The version of bore to tunnel with, when `tunnel` is `bore`.                                            |
| `bore-server`     | `bore.pub`          | The bore server to tunnel through, when `tunnel` is `bore`, such as one you run yourself.               |

It sets the `endpoint` output to the public address of the queue and `tasks` to the number of tasks.

### Worker

| Input          | Default    | Description                                                                                                    |
| -------------- | ---------- | -------------------------------------------------------------------------------------------------------------- |
| `run`          |            | A bash command that runs a batch of tasks, given as arguments and in `BORED_CI_TASKS`, one per line. Required. |
| `wait-minutes` | `10`       | How long to wait for the coordinator to publish its queue.                                                     |
| `name`         | `bored-ci` | The name of the coordinator's queue.                                                                           |

It sets the `tasks` output to the number of tasks it ran.

Free Pinggy tunnels close after 60 minutes, so the coordinator warns when `timeout-minutes` is 60 or more; for longer runs, use `bore` with a bore server you run, since the public `bore.pub` server is often down.

A worker that stops sending heartbeats for 30 seconds, such as one that was cancelled, is lost: its unfinished tasks go back on the queue for the other workers. Re-running only failed jobs starts a new run attempt with a new queue, so re-run all jobs instead.

## Contributing

See [CONTRIBUTING](CONTRIBUTING.md), [DESIGN](DESIGN.md), [RELEASING](RELEASING.md) and the [CHANGELOG](CHANGELOG.md).

## License

[MIT](LICENSE)
