# Minitest

The commands that `list: files` and `run: minitest` name are those of the runner in [`runners/minitest.yml`](../../runners/minitest.yml); a [custom runner](custom.md) changes them.

The coordinator lists test files, and each worker requires a batch of them with Ruby, which runs their tests when it exits:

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
          run: minitest
```

`list: files` is short for `list: find test -name '*_test.rb' | sort`, and `run: minitest` for `run: bundle exec ruby -Itest -Ilib -e 'ARGV.each { |file| require File.expand_path(file) }'`; write a command out to change it. The coordinator finds the test runner from the files of the project, as [`bored-ci init`](../cli.md#init) does, and `list: minitest:files` names it where a project has several.

Test files require `minitest/autorun`, usually through a `test_helper`, which runs their tests when Ruby exits. Each batch starts a new Ruby process, which loads the application again, so raise the largest batch, such as `batch: auto:20`, when loading takes long compared with running a test file, or load it [once](#loading-once). Ruby exits with an error when any test fails, which fails the whole batch; see [Failures](../failures.md#failed-tests) for how `retries` finds the failing file.

## Loading Once

With `serve: minitest` instead of `run`, each worker loads the application once and runs every batch in the same process, using the adapter that comes with the worker:

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    serve: minitest
```

The adapter runs `bundle exec ruby "$BORED_CI_ADAPTERS/minitest.rb"`, with `test` and `lib` on the load path, and `serve: minitest --seed 1` passes its arguments, such as `--seed`, `--name` or `--exclude`, to every batch. To run it elsewhere, such as in a subdirectory, write the command out, as in `serve: cd app && bundle exec ruby "$BORED_CI_ADAPTERS/minitest.rb"`. Tasks are test files, directories of `_test.rb` files, or [single tests](#single-tests). The adapter reports the test files that failed, so a failing test no longer fails the whole batch; a test file that does not load fails every time it runs, and an error outside tests fails the whole batch.

Each test file loads once per worker, the first time a batch holds it, and a batch runs only the test classes that its files defined, so a test file retried on the same worker runs its tests again without loading it again. Batches share the process, so state that a test leaves behind, such as globals or constants, carries over to the next batch, and `Minitest.after_run` hooks run when the adapter exits, not after each batch. Rails projects that run `rails test` need its setup, such as fixtures and the test database, loaded by their `test_helper`, as it usually is.

## Single Tests

A slow test file keeps one worker busy while the others run out of work, since a file is the smallest task. With `serve: minitest`, a task can also be one test, as a test file and the name of the test, such as `test/user_test.rb:test_name`, so workers share the tests of a slow file. List the tests rather than the files in the coordinator:

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: tests
    workers: 3
```

`list: tests` is short for `list: grep -H -o 'def test_[A-Za-z0-9_?!]*' $(find test -name '*_test.rb' | sort) | sed 's/:def /:/'`, and workers must use `serve: minitest`, since `run: minitest` requires files. It lists tests written as `def test_name`; for tests declared another way, such as Rails' `test "name"`, print the names that Minitest gives them. A worker loads a test file the first time a batch names one of its tests, and runs only the tests that the batch names. The adapter reports each failed test on its own, and fails a task that names a test that its file does not define. Timings are then kept for each test, so the slowest tests run first.
