# RSpec

The commands on this page come from [`runners/rspec.yml`](../../runners/rspec.yml). To change one, write it out in the workflow, or use a [custom runner](custom.md).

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

- `list: files` runs `find spec -name '*_spec.rb' | sort`.
- `run: rspec` runs `bundle exec rspec`.

In a project with several test runners, name this one with `list: rspec:files`.

The coordinator needs no Ruby, since `find` lists the files. Each batch starts a new `rspec` process, which loads the application again, so raise the largest batch, such as `batch: auto:20`, when loading takes long compared with running a spec file, or load it [once](#loading-once). `rspec` exits with an error when any example fails, which fails the whole batch; see [Failures](../failures.md#failed-tests) for how `retries` finds the failing file.

## Loading Once

With `serve: rspec` instead of `run`, each worker loads RSpec and the application once and runs every batch in the same process, using the adapter that comes with the worker:

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    serve: rspec
```

The adapter runs `bundle exec ruby "$BORED_CI_ADAPTERS/rspec.rb"`, and `serve: rspec --tag ~slow` passes its arguments to every batch. To run it elsewhere, such as in a subdirectory, write the command out, as in `serve: cd app && bundle exec ruby "$BORED_CI_ADAPTERS/rspec.rb"`. It reports the spec files that failed, or the examples for tasks that name [single examples](#single-examples), so a failing example no longer fails the whole batch; a spec file that does not load, or an error outside examples, still does.

Batches share the process, so state that a spec leaves behind, such as globals and constants, carries over to the next batch. Suite hooks run once for the worker, as they do for `rspec` with the whole suite, not for every batch: `before(:suite)` hooks run before the first batch, and one that fails fails the batch and runs again for the next, and `after(:suite)` hooks run when the worker is done, where one that fails fails the worker. RSpec loads each batch's spec files again, so a spec file retried on the same worker redefines what it defines.

### Process Setup

To run code in the process before the adapter and the suite load, such as setting an encoding that a Rake task would set, give Ruby the options in `RUBYOPT`, which `bundle exec` keeps: `-E` sets `Encoding.default_external`, and `-r` requires a file after Bundler sets up the gems.

```yaml
- uses: dblock/bored-ci/worker@v0
  env:
    RUBYOPT: -E US-ASCII -r./spec/setup.rb
  with:
    serve: rspec
```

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

## Splitting Slow Files

`list: tests` queues every example, and loads every spec file to list them. `list: files:60s` instead queues spec files, except the files that took 60 seconds or more in an earlier run, which it queues as their examples, so that workers share them:

```yaml
- uses: ruby/setup-ruby@v1
  with:
    bundler-cache: true
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: files:60s
```

- The first run, without timings, queues files, and later runs split the slow ones by the [timings](../../DESIGN.md#timings) of the run before.
- The coordinator runs `bundle exec rspec --dry-run` on the slow files only, so it needs Ruby and the project's gems, but loads only those files.
- A file's estimate carries over to its examples when it starts being split, and the sum of its examples' estimates to the file when it stops.
- Timings are kept only with `batch: auto` or `time` batches, and `timings` on, so splitting needs those too.
- The threshold is in seconds, such as `files:30s` or `files:2.5s`.
