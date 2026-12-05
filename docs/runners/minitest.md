# Minitest

The commands that `list: tests`, `list: files`, `run: minitest` and `serve: minitest` name are those of the runner in [`runners/minitest.yml`](../../runners/minitest.yml); a [custom runner](custom.md) changes them.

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

A task is one test, as a test file and the name of the test, such as `test/user_test.rb:test_name`, so workers share the tests of a slow file rather than one of them running it alone, and timings are kept for each test, so the slowest tests run first. The coordinator finds the test runner from the files of the project, as [`bored-ci init`](../cli.md#init) does, and `list: minitest:tests` names it where a project has several.

## Listing Tests

`list: tests` reads the test files without loading them, so the coordinator needs no Ruby. It lists each test written as `def test_name` in the files that `find test -name '*_test.rb'` finds, and lists a file whole when it declares tests another way, with `test "name"`, `it` or `describe`, or has no `def test_name`. It misses tests that a file with `def test_name` tests gets some other way, such as from a module that it includes or a class that it inherits from, so use [`list: files`](#test-files) for a project with such tests, or a command that prints the names that Minitest gives them.

## Loading Once

`serve: minitest` loads the application once in each worker and runs every batch in the same process, using the adapter that comes with the worker. The adapter runs `bundle exec ruby "$BORED_CI_ADAPTERS/minitest.rb"`, with `test` and `lib` on the load path, and `serve: minitest --seed 1` passes its arguments, such as `--seed`, `--name` or `--exclude`, to every batch. To run it elsewhere, such as in a subdirectory, write the command out, as in `serve: cd app && bundle exec ruby "$BORED_CI_ADAPTERS/minitest.rb"`. Tasks are single tests, test files, or directories of `_test.rb` files.

A worker loads a test file the first time a batch names it or one of its tests, and runs only the tests that the batch names, so a test retried on the same worker runs again without loading its file again. The adapter reports each failed test on its own, so a failing test does not fail the whole batch, and fails a task that names a test that its file does not define; a test file that does not load fails every time it runs, and an error outside tests fails the whole batch. Batches share the process, so state that a test leaves behind, such as globals or constants, carries over to the next batch, and `Minitest.after_run` hooks run when the adapter exits, not after each batch. Rails projects that run `rails test` need its setup, such as fixtures and the test database, loaded by their `test_helper`, as it usually is.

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

`list: files` is short for `list: find test -name '*_test.rb' | sort`, and `run: minitest` for `run: bundle exec ruby -Itest -Ilib -e 'ARGV.each { |file| require File.expand_path(file) }'`; write a command out to change it. `run: minitest` takes files only, not single tests. Test files require `minitest/autorun`, usually through a `test_helper`, which runs their tests when Ruby exits. Each batch starts a new Ruby process, which loads the application again, so raise the largest batch, such as `batch: auto:20`, when loading takes long compared with running a test file. Ruby exits with an error when any test fails, which fails the whole batch; see [Failures](../failures.md#failed-tests) for how `retries` finds the failing file.
