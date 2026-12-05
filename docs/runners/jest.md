# Jest

The commands that `list: files` and `run: jest` name are those of the runner in [`runners/jest.yml`](../../runners/jest.yml); a [custom runner](custom.md) changes them.

The coordinator lists test files with Jest's own configuration, and each worker runs a batch of them:

```yaml
permissions:
  contents: read
  id-token: write

jobs:
  coordinator:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          cache: npm
      - run: npm ci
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
      - uses: actions/setup-node@v7
        with:
          cache: npm
      - run: npm ci
      - uses: dblock/bored-ci/worker@v0
        with:
          run: jest
```

`list: files` is short for `list: npx jest --listTests | sed "s|^$PWD/||" | sort`, and `run: jest` for `run: npx jest --runTestsByPath`; write a command out to change it. The coordinator finds the test runner from the files of the project, as [`bored-ci init`](../cli.md#init) does, and `list: jest:files` names it where a project has several.

`jest --listTests` prints absolute paths, so `sed` makes them relative to the repository, which keeps the summary short. `--runTestsByPath` runs exactly the files given, rather than treating them as patterns that may match others. Each batch starts Node and Jest again, which can instead start [once](#loading-once).

To skip installing dependencies in the coordinator, list the files with `find` instead, such as `find src -name '*.test.js' | sort`, as long as it matches the files that Jest would run.

## Loading Once

With `serve: jest` instead of `run`, each worker starts Node and Jest once and runs every batch in the same process, using the adapter that comes with the worker:

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    serve: jest
```

The adapter runs `node "$BORED_CI_ADAPTERS/jest.mjs"` with the Jest that the project installed, and `serve: jest --ci` passes its arguments, such as `--ci`, `--runInBand` or `--testNamePattern`, to every batch. To run it elsewhere, such as in a subdirectory, write the command out, as in `serve: cd app && node "$BORED_CI_ADAPTERS/jest.mjs"`. Tasks are test files, which it runs by path. It reports the test files that failed, including those that do not load or do not exist, so a failing test no longer fails the whole batch; an error outside test files, such as in a global setup, still does.

Jest still loads each test file and the modules it requires in a fresh module registry, so loading once saves starting Node and Jest and reading its configuration for every batch, not loading the code under test. Global setup and teardown run for every batch.
