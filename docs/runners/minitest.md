# Minitest

The commands on this page come from [`runners/minitest.yml`](../../runners/minitest.yml). To change one, write it out in the workflow, or use a [custom runner](custom.md).

The coordinator lists single tests, and each worker loads the application once and runs batches of them in the same process:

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
          list: tests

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
          serve: minitest
```

A task is one test, such as `test/user_test.rb:test_name`, so workers share the tests of a slow file, and the slowest tests run first. In a project with several test runners, name this one with `list: minitest:tests`.

## Listing Tests

`list: tests` reads the files that `find test -name '*_test.rb'` finds, without loading them, so the coordinator needs no Ruby.

- A test written as `def test_name` is a task.
- A file that declares tests another way, with `test "name"`, `it` or `describe`, is one task, and so is a file with no `def test_name`.
- It misses tests that a file with `def test_name` tests also inherits or includes from elsewhere. For a project with such tests, use [`list: files`](#test-files).

## Loading Once

`serve: minitest` loads the application once in each worker and runs every batch in the same process.

- Tasks are single tests, test files, or directories of `_test.rb` files.
- Only the tests that failed fail, not the whole batch. A test file that does not load fails, and an error outside tests fails the batch.
- `serve: minitest --seed 1` passes its arguments, such as `--seed`, `--name` or `--exclude`, to every batch.
- `serve: minitest` loads Minitest plugins as Minitest does: Minitest 5 loads every plugin it finds, and Minitest 6 only those that the project loads, with `Minitest.load` or `Minitest.load_plugins`, usually in its `test_helper`.
- `serve: minitest` runs `bundle exec ruby "$BORED_CI_ADAPTERS/minitest.rb"`, with `test` and `lib` on the load path. To run it in a subdirectory, write the command out, as in `serve: cd app && bundle exec ruby "$BORED_CI_ADAPTERS/minitest.rb"`.

Batches share one process, so what a test leaves behind, such as globals and constants, carries over to the next batch, and `Minitest.after_run` hooks run once, when the worker is done, where one that fails fails the worker. Rails projects need the setup of `rails test`, such as fixtures and the test database, loaded by their `test_helper`, as it usually is.

### Process Setup

To run code in the process before the adapter and the tests load, give Ruby the options in `RUBYOPT`, which `bundle exec` keeps: `-E` sets `Encoding.default_external`, and `-r` requires a file after Bundler sets up the gems.

```yaml
- uses: dblock/bored-ci/worker@v0
  env:
    RUBYOPT: -E US-ASCII -r./test/setup.rb
  with:
    serve: minitest
```

## Test Files

To hand out test files instead, list them in the coordinator, and run them in the workers with `serve: minitest`, or with `run: minitest`, which starts Ruby for each batch:

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: files
```

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    run: minitest
```

- `list: files` runs `find test -name '*_test.rb' | sort`.
- `run: minitest` runs `bundle exec ruby -Itest -Ilib -e 'ARGV.each { |file| require File.expand_path(file) }'`. It takes files only, not single tests, and the files must require `minitest/autorun`, usually through a `test_helper`.

With `list: files:60s`, test files that took 60 seconds or more in an earlier run are queued as their single tests, as `list: tests` lists them, and other files whole; see [Splitting Slow Files](rspec.md#splitting-slow-files). Run them with `serve: minitest`, since `run: minitest` takes files only.

Each batch starts a new Ruby process, which loads the application again. When loading is slow, raise the largest batch, such as `batch: auto:20`. One failing test fails the whole batch; see [Failures](../failures.md#failed-tests) for how `retries` finds the failing file.
