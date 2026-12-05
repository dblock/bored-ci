# Vitest

The commands that `list: files` and `run: vitest` name are those of the runner in [`runners/vitest.yml`](../../runners/vitest.yml); a [custom runner](custom.md) changes them.

The coordinator lists test files with the configuration of Vitest, and each worker runs a batch of them:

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
          run: vitest
```

`list: files` is short for `list: npx vitest list --filesOnly | sort`, and `run: vitest` for `run: npx vitest run`; write a command out to change it. The coordinator finds the test runner from the files of the project, as [`bored-ci init`](../cli.md#init) does, and `list: vitest:files` names it where a project has several.

`vitest list --filesOnly` prints the test files relative to the project. `vitest run` treats each file it is given as a filter that matches every test file whose path contains it, so `a.test.ts` also runs `b/a.test.ts`; the adapter below runs exactly the files given. Each batch starts Node, Vitest and its Vite server again, which can instead start [once](#loading-once).

## Loading Once

With `serve: vitest` instead of `run`, each worker starts Vitest once and runs every batch in the same process, using the adapter that comes with the worker:

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    serve: vitest
```

The adapter runs `node "$BORED_CI_ADAPTERS/vitest.mjs"` with the Vitest that the project installed, and `serve: vitest --project unit` passes its arguments, such as `--project`, `--testNamePattern` or `--reporter`, to every batch. To run it elsewhere, such as in a subdirectory, write the command out, as in `serve: cd app && node "$BORED_CI_ADAPTERS/vitest.mjs"`. Tasks are test files or directories of test files, which it finds among those that the configuration of Vitest includes when it starts. It reports the tasks that failed, including those that do not load or are not test files, so a failing test no longer fails the whole batch; an unhandled error outside tests still does.

Vitest still runs each test file in an isolated module graph, unless its configuration turns `isolate` off, so loading once saves starting Node, Vitest and the Vite server for every batch, and transforming modules that an earlier batch already transformed, not running the code under test. Global setup runs once, when the first batch starts.
