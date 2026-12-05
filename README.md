<img src="assets/logo.svg" alt="bored-ci logo: a green tunnel with an orange task fanning out to three green workers" width="160">

# bored-ci

[![Test](https://github.com/dblock/bored-ci/actions/workflows/test.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/test.yml) [![Ruby Adapters](https://github.com/dblock/bored-ci/actions/workflows/adapters-ruby.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/adapters-ruby.yml) [![Node Adapters](https://github.com/dblock/bored-ci/actions/workflows/adapters-node.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/adapters-node.yml) [![Demo](https://github.com/dblock/bored-ci/actions/workflows/demo.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/demo.yml) [![Lint](https://github.com/dblock/bored-ci/actions/workflows/lint.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/lint.yml) [![Package](https://github.com/dblock/bored-ci/actions/workflows/package.yml/badge.svg)](https://github.com/dblock/bored-ci/actions/workflows/package.yml) [![Coverage](https://coveralls.io/repos/github/dblock/bored-ci/badge.svg?branch=main)](https://coveralls.io/github/dblock/bored-ci?branch=main)

Distribute tests across GitHub Actions jobs from a queue, without any service outside GitHub Actions.

One coordinator job lists the tests, puts them in a [Valkey](https://valkey.io) queue that it runs in a container, and exposes it to the internet through a TCP tunnel: [Pinggy](https://pinggy.io)'s free TCP tunnels over `ssh` by default, or [bore](https://github.com/ekzhang/bore). Worker jobs in the same workflow run find the queue through an artifact, take batches of tests until none are left, and run them. Fast workers take more batches, so the jobs finish at about the same time.

## Installation

There is nothing to install: reference `dblock/bored-ci/coordinator` and `dblock/bored-ci/worker`, or `dblock/bored-ci` for either, from a workflow, as below. They run on the runner's own Node.

The [`bored-ci`](https://www.npmjs.com/package/bored-ci) npm package installs a `bored-ci` [command](docs/cli.md) that writes the workflow for a project with `npx bored-ci init`, estimates how its workers split the tests with `npx bored-ci list`, runs them on local workers with `npx bored-ci run`, and prints the results of a workflow run with `npx bored-ci status`.

## Usage

Add a coordinator job and a matrix of worker jobs to a workflow. They start together: workers wait for the coordinator to publish its queue. The `id-token: write` permission lets each job prove to the queue that it belongs to the run; see [Security](docs/security.md).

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

`list: files` lists the test files of the project's test runner and `run: rspec` runs a batch of them with RSpec; `list: tests` lists single tests where the runner can, as [Minitest](docs/runners/minitest.md), whose recipe uses it, [RSpec](docs/runners/rspec.md#single-examples) and [pytest](docs/runners/pytest.md#single-tests) do, which spreads the tests of a slow file over the workers. Both inputs also take a bash command: the `list` command prints one task per line, and the `run` command runs a batch of them, appended as arguments, so tasks can be test files for any test runner. A worker job fails when any of its tests fail. The coordinator job fails only when some tests could not run, and writes a summary of every worker, failed test and flaky test to the run. See [Failures](docs/failures.md) for how bored-ci handles failed and flaky tests, lost and late workers, and a coordinator that cannot start, and [Security](docs/security.md) for how it keeps others out of the queue.

A project adds a custom runner, or changes the commands of one of these, with a file that the `runner` input of both jobs names, such as `runner: ci/mocha.yml` with `list: files` and `run: mocha`; see [Custom Runners](docs/runners/custom.md).

```yaml
# ci/mocha.yml
name: Mocha
list:
  files: find test -name '*.test.js' | sort
run: npx mocha
```

`dblock/bored-ci@v0` is both actions in one: it is the coordinator with `list` and a worker with `run` or `serve`, takes the inputs of both, and fails with both or neither.

```yaml
- uses: dblock/bored-ci@v0
  with:
    list: find spec -name '*_spec.rb'
```

There are complete examples for [RSpec](docs/runners/rspec.md), [Minitest](docs/runners/minitest.md), [Jest](docs/runners/jest.md), [Vitest](docs/runners/vitest.md), [pytest](docs/runners/pytest.md), [Go](docs/runners/go.md) and [Cargo](docs/runners/cargo.md), and for [custom runners](docs/runners/custom.md).

The coordinator advertises its queue through a workflow artifact. Once the queue answers through the tunnel, the coordinator uploads an artifact named `<name>-endpoint-<run attempt>`, such as `bored-ci-endpoint-1`, with the kind of store and its public host and port, kept for a day. Workers in the same run look for that artifact every second in their first minute and every 5 seconds after that, for up to `wait` seconds, then connect to the address in it, so they need no token and no input naming the address. When the coordinator fails before then, the artifact holds its error instead. When every task has a final result, the coordinator uploads `<name>-done-<run attempt>` so that workers that start later have nothing to do; see [Failures](docs/failures.md).

The coordinator needs a Linux runner with Docker, such as `ubuntu-latest`. Anyone who can see the run's artifacts can read the queue's address; on a public repository, that is anyone with a GitHub account. So the coordinator lets a connection through only when it carries an OIDC token that GitHub issued to a job in the same run. With `auth: none`, or without the `id-token: write` permission, as in pull requests from forks, the queue is open to anyone who learns its address; see [Security](docs/security.md).

## Configuration

### Coordinator

| Input     | Default    | Description                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`    |            | A bash command that prints the tasks to distribute, one per line, or `files` for the test files or `tests` for the single tests of the project's test runner, which a prefix names when the project has several, as in `minitest:tests`. Required.                                                                                                                                                                         |
| `runner`  |            | The file of a [custom runner](docs/runners/custom.md), which `list: files` then uses, looked for with or without `.yml` in the working directory, then in the root of the repository, then in `.github/bored-ci/runners`.                                                                                                                                                                                                  |
| `workers` |            | The number of worker jobs, which `auto` and `time` batches count from the start; without it they count the jobs of the workers' matrix, from the worker's `jobs` input. With it, the coordinator also waits for that many workers, and fails at once when every worker is lost with tasks left; see [Failures](docs/failures.md#lost-workers).                                                                             |
| `batch`   | `auto`     | How many tasks a worker takes and runs at once: `auto` for batches that shrink as the queue empties, from at most 10 tasks down to one, so workers finish close together, and that stop early when their tasks are slow; `time` for batches that shrink by the estimated time of their tasks, so short tasks share a start-up; either with another largest batch, such as `auto:20`; or a number for batches of that size. |
| `timings` | `true`     | Use timings of earlier runs, kept in the Actions cache, to run the slowest tasks first in `auto` and `time` batches, to keep the slowest out of the same `auto` batch and to size `time` batches; `false` turns this off, and another value replaces the `bored-ci-timings` prefix of their file. See [Design](DESIGN.md#timings).                                                                                         |
| `retries` | `0`        | How many times to retry a failed task. Retried tasks run one at a time; those that then pass are flaky.                                                                                                                                                                                                                                                                                                                    |
| `bail`    | `0`        | Stop after this many tasks fail; `0` runs every task. See [Bail](docs/failures.md#bail).                                                                                                                                                                                                                                                                                                                                   |
| `standby` | `1`        | How many workers stand by when the queue is empty, for the tasks of workers that are lost, while the others exit: `0` lets every worker exit, and the number of workers keeps them all until every task is done. See [Lost Workers](docs/failures.md#lost-workers).                                                                                                                                                        |
| `timeout` | `1800`     | How long to wait for every worker to finish, in seconds.                                                                                                                                                                                                                                                                                                                                                                   |
| `name`    | `bored-ci` | Names the queue, to run more than one coordinator in a workflow.                                                                                                                                                                                                                                                                                                                                                           |
| `store`   | `valkey`   | The store that holds the queue, [`valkey`](docs/stores/valkey.md), optionally with a tag of its image, such as `valkey:8.1`.                                                                                                                                                                                                                                                                                               |
| `tunnel`  | `pinggy`   | How to expose the queue: [`pinggy`](docs/tunnels/pinggy.md) or [`bore`](docs/tunnels/bore.md), optionally with a server, such as `bore://bore.example.com`.                                                                                                                                                                                                                                                                |
| `auth`    | `oidc`     | How workers prove that they belong to the run before they reach the queue: `oidc` for GitHub OIDC tokens, which needs the `id-token: write` permission and falls back to an open queue with a warning without it, or `none` for an open queue; see [Security](docs/security.md).                                                                                                                                           |

It sets the `endpoint` output to the public address of the queue and `tasks` to the number of tasks.

### Worker

| Input                                 | Default     | Description                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`                                 |             | A bash command that runs a batch of tasks, given as arguments and in `BORED_CI_TASKS`, one per line, or the name of a test runner for its usual command: `rspec`, `minitest`, `jest`, `vitest`, `pytest`, `go` or `cargo`.                                                                                                                                                                                                                      |
| `serve`                               |             | A bash command that starts a runner once and feeds it every batch over the [serve protocol](DESIGN.md#serve), or the name of an adapter that comes with the worker: `rspec` for [RSpec](docs/runners/rspec.md#loading-once), `minitest` for [Minitest](docs/runners/minitest.md#loading-once), `jest` for [Jest](docs/runners/jest.md#loading-once) or `vitest` for [Vitest](docs/runners/vitest.md#loading-once); set either `run` or `serve`. |
| `runner`                              |             | The file of a [custom runner](docs/runners/custom.md), which `run` and `serve` then name, looked for as the coordinator's `runner`.                                                                                                                                                                                                                                                                                                             |
| `wait`                                | `600`       | How long to wait for the coordinator to publish its queue, in seconds.                                                                                                                                                                                                                                                                                                                                                                          |
| `replay`                              | `60`        | When re-running only failed jobs, how long to wait for a coordinator before replaying the failed tasks, in seconds; see [Running Jobs Again](docs/failures.md#running-jobs-again).                                                                                                                                                                                                                                                              |
| `jobs`                                | matrix size | The number of worker jobs, which `auto` and `time` batches count from the start, so that the first worker to start does not take a batch sized for a queue of its own; the coordinator's `workers` input takes its place. The default is the number of jobs in the job's matrix, `strategy.job-total`, so set it when the jobs of the matrix are not exactly the workers of the queue.                                                          |
| output to the number of tasks it ran. |

## Demo

On [Posebook](https://github.com/dblock/posebook)'s 1,253 examples across eight workers, bored-ci finished the whole workflow in a median of 133 seconds, 2.3× faster than [`parallel_tests-ci`](https://github.com/dblock/parallel_tests-ci) (304 seconds) and 3.8× faster than running the specs serially (504 seconds).

<img src="assets/demo.svg" alt="Posebook on eight workers, median of three runs: parallel_tests-ci, slowest worker 85.17s of RSpec and 304s of workflow; bored-ci, 67.84s and 133s" width="480">

- Serial: [1](https://github.com/dblock/posebook/actions/runs/47524923345/attempts/1), [2](https://github.com/dblock/posebook/actions/runs/47524923345/attempts/2), [3](https://github.com/dblock/posebook/actions/runs/47524923345/attempts/3).
- `parallel_tests-ci`: [1](https://github.com/dblock/posebook/actions/runs/47268189018), [2](https://github.com/dblock/posebook/actions/runs/47036227317), [3](https://github.com/dblock/posebook/actions/runs/46988332045).
- bored-ci with `batch: time` and `serve: rspec`: [1](https://github.com/dblock/posebook/actions/runs/47458344314/attempts/1), [2](https://github.com/dblock/posebook/actions/runs/47458344314/attempts/2), [3](https://github.com/dblock/posebook/actions/runs/47458344314/attempts/3).

## Contributing

See [CONTRIBUTING](CONTRIBUTING.md), [DESIGN](DESIGN.md), [RELEASING](RELEASING.md), [SECURITY](SECURITY.md) and the [CHANGELOG](CHANGELOG.md).

## License

[MIT](LICENSE)
