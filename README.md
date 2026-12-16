<img src="assets/logo.svg" alt="bored-ci logo: a green tunnel with an orange task fanning out to three green workers" width="160">

# bored-ci

[![npm version](https://img.shields.io/npm/v/bored-ci.svg)](https://www.npmjs.com/package/bored-ci) [![Test](https://github.com/dblock/bored-ci/actions/workflows/test.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/test.yml) [![Lint](https://github.com/dblock/bored-ci/actions/workflows/lint.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/lint.yml) [![Coverage](https://coveralls.io/repos/github/dblock/bored-ci/badge.svg?branch=main)](https://coveralls.io/github/dblock/bored-ci?branch=main)

Split a test suite across GitHub Actions jobs from a shared queue, with no service to run outside GitHub Actions.

A coordinator job lists the tests and puts them in a queue. Worker jobs take a few tests at a time and come back for more until none are left, so no worker sits idle while another is still busy, and the jobs finish at about the same time. Your own machine can even join a run in progress as a [local worker](docs/local-workers.md).

## Results

On a [demo suite](https://github.com/dblock/ci-queue-actions-demo) of 60 tests that take 180 seconds, half of it in one slow file, bored-ci on three workers finished the workflow in 1m24s. One job took 3m18s, and three fixed shards took 2m53s.

<img src="assets/demo.svg" alt="Workflow wall time for the demo's 60 tests, one run each: 198s in one job, 173s with parallel_tests-ci on 3 shards, 100s with ci-queue on 3 workers, and 84s with bored-ci on 3 workers." width="640">

| Workflow                                                                                                                               | Wall Time |
| -------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| [One job](https://github.com/dblock/ci-queue-actions-demo/actions/runs/47541417653)                                                    | 3m18s     |
| [parallel_tests-ci](https://github.com/dblock/ci-queue-actions-demo/actions/runs/47541416831), 3 shards                                | 2m53s     |
| [ci-queue](https://github.com/dblock/ci-queue-actions-demo/actions/runs/47541400827) with an experimental queue for Actions, 3 workers | 1m40s     |
| [bored-ci](https://github.com/dblock/ci-queue-actions-demo/actions/runs/47555074193), 3 workers                                        | 1m24s     |

Each workflow ran once, so a few seconds either way mean nothing. Shards get a fixed list of files before the tests start, so the shard with the slow files runs long while the others idle. A queue hands out work as it runs, and with `list: tests` it hands out single tests, so three workers share the slow file. The [demo](https://github.com/dblock/ci-queue-actions-demo#results) explains the numbers.

## Installation

There is nothing to install: use the actions in a workflow, as below.

To write that workflow for you, run `npx bored-ci init` in the project.

## Usage

Add a coordinator job and a matrix of worker jobs to a workflow.

```yaml
permissions:
  contents: read
  id-token: write

jobs:
  coordinator:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: dblock/bored-ci/coordinator@v0
        with:
          list: files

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
          run: rspec
```

- `list: files` queues the project's test files. `list: tests` queues single tests, which spreads a slow file over the workers.
- `run: rspec` runs each batch with RSpec. `serve: rspec` loads the application once and runs every batch in the same process.
- `id-token: write` lets each job prove that it belongs to the run, which keeps others out of the queue.
- The coordinator needs a Linux runner with Docker, such as `ubuntu-latest`.

A worker job fails when a test that it ran failed, and the coordinator's job summary lists every worker, failed test and flaky test.

## Documentation

Set up:

- Test runners: [RSpec](docs/runners/rspec.md), [Minitest](docs/runners/minitest.md), [Jest](docs/runners/jest.md), [Vitest](docs/runners/vitest.md), [Playwright](docs/runners/playwright.md), [pytest](docs/runners/pytest.md), [Go](docs/runners/go.md), [Cargo](docs/runners/cargo.md), or [any other](docs/runners/custom.md).
- [Command Line](docs/cli.md): `bored-ci init`, and running the queue locally.

Tune:

- [Workers and Processes](docs/workers.md): how many jobs to run, and how many processes in each.
- [Several Queues](docs/queues.md): the same tests in several groups of workers, such as one for each operating system.
- [Failures](docs/failures.md): retries, flaky tests, lost workers and re-running jobs.

Operate:

- [Security](docs/security.md): who can use the queue, and what bored-ci does not protect.
- Tunnels, through which workers reach the queue: [Pinggy](docs/tunnels/pinggy.md), the default, [bore](docs/tunnels/bore.md), or the run's [artifacts](docs/tunnels/artifacts.md), with no tunnel.
- [Local Workers](docs/local-workers.md): `bored-ci work`, which makes your laptop an optional worker of a run in progress.

Reference:

- [Configuration](docs/configuration.md): the inputs and outputs of the actions.
- [Valkey](docs/stores/valkey.md): the store that holds the queue, and its image.
- [Memory](docs/stores/memory.md): the store that keeps the queue in the coordinator's process, with no container.
- [Channel](docs/channel.md): what bored-ci uses of the actions-tunnel library.

## Contributing

See [CONTRIBUTING](CONTRIBUTING.md), [DESIGN](DESIGN.md), [RELEASING](RELEASING.md), [SECURITY](SECURITY.md) and the [CHANGELOG](CHANGELOG.md).

## License

[MIT](LICENSE)
