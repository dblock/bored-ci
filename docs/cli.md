# Command

The [`bored-ci`](https://www.npmjs.com/package/bored-ci) npm package installs a `bored-ci` command that helps set up and check a project's workflow. Run it with `npx bored-ci <command>`, or add it to a project with `npm install --save-dev bored-ci`. `bored-ci <command> --help` lists each command's options.

## Init

`bored-ci init` writes `.github/workflows/bored-ci.yml`, a workflow that runs the project's tests across worker jobs on pushes to the default branch and on pull requests, with the recipe for its test runner from [RSpec](runners/rspec.md), [Jest](runners/jest.md), [pytest](runners/pytest.md) or [Go](runners/go.md).

```console
$ npx bored-ci init
Detected RSpec (Gemfile and spec).
Wrote .github/workflows/bored-ci.yml, which runs the tests on 3 worker(s) with batch auto (up to 10) on pushes to main and on pull requests.
```

It detects the runner from files in the current directory: a `Gemfile` and a `spec` directory for RSpec, a Jest configuration or `jest` in `package.json` for Jest, a pytest configuration or `pytest` in `pyproject.toml`, `requirements.txt` or `setup.cfg` for pytest, and `go.mod` for Go. When it finds none or more than one, pass `--runner`.

| Option      | Default                          | Description                                                                |
| ----------- | -------------------------------- | -------------------------------------------------------------------------- |
| `--runner`  | detected                         | The test runner: `rspec`, `jest`, `pytest` or `go`.                        |
| `--workers` | `3`                              | The number of worker jobs.                                                 |
| `--batch`   | `auto`                           | The coordinator's [`batch`](../README.md#coordinator) input.               |
| `--branch`  | the repository's default branch  | The branch that pushes run the workflow on.                                |
| `--output`  | `.github/workflows/bored-ci.yml` | Where to write the workflow, or `-` to print it.                           |
| `--force`   |                                  | Overwrite an existing workflow; without it, `init` refuses to replace one. |

The workflow is a starting point: adjust its setup steps, such as the Ruby, Node, Python or Go version and how dependencies install, to match the project.

## List

`bored-ci list` runs the list command and estimates how workers would split the tasks, to help choose the number of workers and the batch size. It reads the list command, `batch` and the number of workers from the coordinator in `.github/workflows`, which options override.

```console
$ npx bored-ci list
Listed 42 tasks with find spec -name '*_spec.rb' | sort from .github/workflows/bored-ci.yml.
3 workers with batch auto (up to 10) would take 15 batches of 7, 6, 5, 4 ×2, 3 ×2, 2 ×2, 1 ×6 tasks, in that order.
Each worker would run 14, 14, 14 tasks, if every task took as long.
```

The estimate assumes that every task takes as long and that the workers start together, taking batches as the [Valkey](stores/valkey.md) store hands them out; real tasks vary, so treat it as a guide. The number of workers comes from the coordinator's `workers` input, else from a worker job's matrix with one list, such as `worker: [1, 2, 3]`.

| Option       | Default                                | Description                                                                       |
| ------------ | -------------------------------------- | --------------------------------------------------------------------------------- |
| `--list`     | the coordinator's `list`               | The list command, run with `bash` in the current directory.                       |
| `--workers`  | the workflow's, else `3`               | The number of worker jobs.                                                        |
| `--batch`    | the coordinator's `batch`, else `auto` | The [`batch`](../README.md#coordinator) input.                                    |
| `--workflow` | the workflow with the coordinator      | The workflow to read, when more than one has a coordinator.                       |
| `--name`     | `bored-ci`                             | The coordinator's `name` input, for workflows with more than one coordinator.     |
| `--tasks`    |                                        | Print only the tasks, one per line, such as to check what the list command finds. |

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

| Option      | Default                                  | Description                                                                     |
| ----------- | ---------------------------------------- | ------------------------------------------------------------------------------- |
| `--run`     | the worker's `run`                       | The run command, which receives the tasks as arguments and in `BORED_CI_TASKS`. |
| `--retries` | the coordinator's `retries`, else `0`    | How many times to retry a failed task.                                          |
| `--store`   | the coordinator's `store`, else `valkey` | The [store](../README.md#coordinator), such as `valkey:8.1`.                    |
| `--verbose` |                                          | Print the output of every batch, not only of those that fail.                   |
