# Command Line

The [`bored-ci`](https://www.npmjs.com/package/bored-ci) npm package installs a `bored-ci` command that helps set up and check a project's workflow. Run it with `npx bored-ci <command>`, or add it to a project with `npm install --save-dev bored-ci`. `bored-ci <command> --help` lists each command's options.

Each command prints `bored-ci` and its version, such as `bored-ci 0.8.0`, as the first line of its console output, on the standard error. It leaves the line out when it prints data for another program, as `bored-ci list --tasks` and `bored-ci init --output -` do. The help of a command starts with the same line.

## Init

`bored-ci init` writes `.github/workflows/bored-ci.yml`, a workflow that runs the project's tests across worker jobs on pushes to the default branch and on pull requests, with the recipe for its test runner from [RSpec](runners/rspec.md), [Minitest](runners/minitest.md), [Jest](runners/jest.md), [Vitest](runners/vitest.md), [Playwright](runners/playwright.md), [pytest](runners/pytest.md), [Go](runners/go.md) or [Cargo](runners/cargo.md).

```console
$ npx bored-ci init
Detected RSpec (Gemfile and spec).
Wrote .github/workflows/bored-ci.yml, which runs the tests on 3 worker(s) with batch auto (up to 10) on pushes to main and on pull requests.
```

It detects the runner from files in the current directory: a `Gemfile` and a `spec` directory for RSpec, a `Gemfile` and a `test` directory for Minitest, a Jest configuration or `jest` in `package.json` for Jest, a Vitest configuration or `vitest` in `package.json` for Vitest, a Playwright configuration or `@playwright/test` in `package.json` for Playwright, a pytest configuration or `pytest` in `pyproject.toml`, `requirements.txt` or `setup.cfg` for pytest, `go.mod` for Go, and `Cargo.toml` for Cargo. When it finds none or more than one, pass `--runner`; the workflow then names the runner in the coordinator's `list` input, as in `list: rspec:files`, since the coordinator detects it the same way.

| Option      | Default                          | Description                                                                                                                                           |
| ----------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--runner`  | detected                         | The test runner: `rspec`, `minitest`, `jest`, `vitest`, `playwright`, `pytest`, `go` or `cargo`, or the file of a [custom runner](runners/custom.md). |
| `--workers` | `3`                              | The number of worker jobs.                                                                                                                            |
| `--batch`   | `auto`                           | The coordinator's [`batch`](configuration.md#coordinator) input.                                                                                      |
| `--branch`  | the repository's default branch  | The branch that pushes run the workflow on.                                                                                                           |
| `--output`  | `.github/workflows/bored-ci.yml` | Where to write the workflow, or `-` to print it.                                                                                                      |
| `--force`   |                                  | Overwrite an existing workflow; without it, `init` refuses to replace one.                                                                            |

The workflow is a starting point: adjust its setup steps, such as the Ruby, Node, Python or Go version and how dependencies install, to match the project.

## List

`bored-ci list` runs the list command and estimates how workers would split the tasks, to help choose the number of workers and the batch size. It reads the list command, `batch` and the number of workers from the coordinator in `.github/workflows`; options override them.

```console
$ npx bored-ci list
Listed 42 tasks with find spec -name '*_spec.rb' | sort from .github/workflows/bored-ci.yml.
3 workers with batch auto (up to 10) would take 15 batches of 7, 6, 5, 4 ×2, 3 ×2, 2 ×2, 1 ×6 tasks, in that order.
Each worker would run 14, 14, 14 tasks, if every task took as long.
```

The estimate assumes that every task takes as long and that the workers start together, taking batches as the [Valkey](stores/valkey.md) store hands them out; real tasks vary, so treat it as a guide. The number of workers comes from the `workers` input of the workers that [set it for their queue](queues.md#settings-of-a-queue), else from the coordinator's, else from a worker job's matrix with one list, such as `worker: [1, 2, 3]`; the batch comes from the workers' `batch` input before the coordinator's.

| Option        | Default                                | Description                                                                                                   |
| ------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--list`      | the coordinator's `list`               | The list command, run with `bash` in the current directory.                                                   |
| `--runner`    | the coordinator's `runner`             | The file of a [custom runner](runners/custom.md).                                                             |
| `--workers`   | the workflow's, else `3`               | The number of worker jobs.                                                                                    |
| `--processes` | the worker's `processes`, else `1`     | In how many [processes](workers.md#processes) each worker runs batches; `auto` in the workflow counts as `1`. |
| `--batch`     | the coordinator's `batch`, else `auto` | The [`batch`](configuration.md#coordinator) input.                                                            |
| `--workflow`  | the workflow with the coordinator      | The workflow to read, when more than one has a coordinator.                                                   |
| `--name`      | `bored-ci`                             | The coordinator's `id` input, or else its `name`, for workflows with more than one coordinator.               |
| `--tasks`     |                                        | Print only the tasks, one per line, such as to check what the list command finds.                             |

## Run

`bored-ci run` runs the tests on this machine the way the workflow runs them on GitHub Actions: it starts the store in Docker, fills the queue with the tasks from the list command, and runs workers that each take batches and run them with the run command, retrying failed tasks. It needs Docker, but neither a tunnel nor OIDC, since the workers run in the same process.

```console
$ npx bored-ci run --workers 2
Running 4 tasks on 2 workers with batch auto (up to 10) and 0 retries.
[worker 1] passed: spec/accounts_spec.rb
[worker 2] failed: spec/billing_spec.rb
...
[worker 1] passed: spec/carts_spec.rb
[worker 2] passed: spec/orders_spec.rb
Ran 4 task(s) on 2 worker(s): 1 failed, 0 flaky.
  worker 2 (local): 2 task(s), 1 failed in 3s, failed.
  worker 1 (local): 2 task(s), 0 failed in 2s, passed.
Failed:
  spec/billing_spec.rb
```

It prints a line for each batch, followed by the batch's output when it fails, and a summary at the end, then exits with 1 when a task failed. Workers run their batches at the same time in the current directory, so tests that share state, such as a database, may need the same isolation as on a single machine. Interrupting it stops the store.

It takes the options of [List](#list), except `--tasks`, and these:

| Option      | Default                                  | Description                                                                                                           |
| ----------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `--run`     | the worker's `run`                       | The run command, which receives the tasks as arguments and in `BORED_CI_TASKS`.                                       |
| `--retries` | the coordinator's `retries`, else `0`    | How many times to retry a failed task.                                                                                |
| `--bail`    | the coordinator's `bail`, else `0`       | Stop after this many tasks fail; `0` runs every task.                                                                 |
| `--store`   | the coordinator's `store`, else `valkey` | The [store](configuration.md#coordinator), such as `valkey:8.1`, `valkey=<image>` or `memory`, which needs no Docker. |
| `--verbose` |                                          | Print the output of every batch, not only of those that fail.                                                         |

## Work

`bored-ci work <owner/repo>` makes your machine an optional worker of a run that is in progress, which takes batches and runs them at the run's commit in a throwaway checkout. It picks the pull requests that you opened and started, not on the default branch, and widens with `--author`, `--any-author`, `--include-default-branch` and `--event`; it never runs a fork. It runs without asking, so its filter matters. It presents your operating system, which `--os` changes, in the summary only, and with `--workers` it runs several workers, each in a checkout of its own. It runs the code on your machine and is not a sandbox. [Local Workers](local-workers.md) has the setup, every option and the security model.

```console
$ npx bored-ci work owner/repo --once
```

## Status

`bored-ci status` prints the results of a workflow run from its id or URL: which workers ran how many tasks for how long, which tasks failed or were flaky, and the commands that [reproduce](failures.md#reproducing-failures) each batch in which tasks failed. It reads the `<name>-results-<run attempt>` artifact, or `<name>-<queue>-results-<run attempt>` with `--queue`, that the coordinator uploads when the workers are done, so it needs a token that can read the run's artifacts, from `GH_TOKEN` or `GITHUB_TOKEN`, else from `gh auth token`.

```console
$ npx bored-ci status https://github.com/owner/repo/actions/runs/123
Test run 123, attempt 1, completed with failure: https://github.com/owner/repo/actions/runs/123
Ran 42 task(s) on 3 worker(s): 1 failed, 2 flaky.
  GitHub Actions 2 (worker (1)): 14 task(s), 0 failed in 1m 5s, passed.
  GitHub Actions 3 (worker (2)): 15 task(s), 1 failed in 1m 12s, failed.
  GitHub Actions 4 (worker (3)): 13 task(s), 0 failed in 58s, passed.
Failed:
  spec/billing_spec.rb
Flaky:
  spec/carts_spec.rb
  spec/orders_spec.rb
Reproduce:
  GitHub Actions 3 (worker (2)):
    # The batch:
    bundle exec rspec spec/billing_spec.rb spec/carts_spec.rb --seed 4321
    # Everything that its process ran up to it:
    bundle exec rspec spec/users_spec.rb spec/billing_spec.rb spec/carts_spec.rb --seed 4321
  GitHub Actions 2 (worker (1)):
    # The batch:
    bundle exec rspec spec/orders_spec.rb --seed 1234
```

It exits with 1 and says why when the run has no results artifact: while the workers are still running, when the coordinator failed, has another name or queue, or predates the artifact, or once the repository's artifact retention has expired.

| Option      | Default                                        | Description                                                                |
| ----------- | ---------------------------------------------- | -------------------------------------------------------------------------- |
| `--repo`    | the one in the URL, else the `origin` remote's | The repository, as `owner/repo`.                                           |
| `--attempt` | the one in the URL, else the latest            | The run attempt.                                                           |
| `--name`    | `bored-ci`                                     | The coordinator's `id` input, or else its `name`.                          |
| `--queue`   |                                                | The `queue` input of the workers, when they [name their queue](queues.md). |
| `--json`    |                                                | Print the results as JSON.                                                 |
