# RSpec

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
          list: find spec -name '*_spec.rb' | sort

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

The coordinator needs no Ruby, since `find` lists the files. Each batch starts a new `rspec` process, which loads the application again, so raise the largest batch, such as `batch: auto:20`, when loading takes long compared with running a spec file. `rspec` exits with an error when any example fails, which fails the whole batch; see [Failures](../failures.md#failed-tests) for how `retries` finds the failing file.

The [`Test` workflow](../../.github/workflows/test.yml) runs the specs in [`demo`](../../demo) this way.
