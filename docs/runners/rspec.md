# RSpec

The commands that `list: files`, `list: tests`, `run: rspec` and `serve: rspec` name are those of the runner in [`runners/rspec.yml`](../../runners/rspec.yml); a [custom runner](custom.md) changes them.

The coordinator lists spec files, and each worker runs a batch of them with `rspec`:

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

`list: files` is short for `list: find spec -name '*_spec.rb' | sort`, and `run: rspec` for `run: bundle exec rspec`; write a command out to change it. The coordinator finds the test runner from the files of the project, as [`bored-ci init`](../cli.md#init) does, and `list: rspec:files` names it where a project has several.

The coordinator needs no Ruby, since `find` lists the files. Each batch starts a new `rspec` process, which loads the application again, so raise the largest batch, such as `batch: auto:20`, when loading takes long compared with running a spec file, or load it [once](#loading-once). `rspec` exits with an error when any example fails, which fails the whole batch; see [Failures](../failures.md#failed-tests) for how `retries` finds the failing file.

## Loading Once

With `serve: rspec` instead of `run`, each worker loads RSpec and the application once and runs every batch in the same process, using the adapter that comes with the worker:

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    serve: rspec
```

The adapter runs `bundle exec ruby "$BORED_CI_ADAPTERS/rspec.rb"`, and `serve: rspec --tag ~slow` passes its arguments to every batch. To run it elsewhere, such as in a subdirectory, write the command out, as in `serve: cd app && bundle exec ruby "$BORED_CI_ADAPTERS/rspec.rb"`. It reports the spec files that failed, or the examples for tasks that name [single examples](#single-examples), so a failing example no longer fails the whole batch; a spec file that does not load, or an error outside examples, still does.

Batches share the process, so state that a spec leaves behind, such as globals, constants or `before(:suite)` hooks, carries over to the next batch. `before(:suite)` hooks also run again for every batch. RSpec loads each batch's spec files again, so a spec file retried on the same worker redefines what it defines.

## Single Examples

A slow spec file keeps one worker busy while the others run out of work, since a file is the smallest task. With `list: tests`, a task is one example, by the id that RSpec gives it, such as `spec/user_spec.rb[1:2]`, so workers share the examples of a slow file, and timings are kept for each example, so the slowest run first. RSpec lists the examples, so the coordinator needs Ruby and the project's gems:

```yaml
- uses: ruby/setup-ruby@v1
  with:
    bundler-cache: true
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: tests
```

`list: tests` runs `bundle exec rspec --dry-run` and prints the id of each example. It loads every spec file and what they require, such as `spec_helper` or `rails_helper`, without running examples or hooks, so the coordinator needs whatever loading them needs, which for some Rails projects is the test database. It fails when a spec file does not load. Workers run the ids with `run: rspec` or `serve: rspec`, since `rspec` takes them as it takes files; with `serve: rspec` a failed example fails only its own task, and RSpec loads a spec file again in every batch that names one of its examples.

The [`Demo` workflow](../../.github/workflows/demo.yml) runs the specs in [`demo`](../../demo) this way.
