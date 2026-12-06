# Vitest

The commands on this page come from [`runners/vitest.yml`](../../runners/vitest.yml). To change one, write it out in the workflow, or use a [custom runner](custom.md).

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

- `list: files` runs `npx vitest list --filesOnly | sort`.
- `run: vitest` runs `npx vitest run`.

In a project with several test runners, name this one with `list: vitest:files`.

Vitest lists the files, so the coordinator installs the project's dependencies.

`vitest run` treats each file as a filter that matches every test file whose path contains it, so `a.test.ts` also runs `b/a.test.ts`; `serve: vitest` runs exactly the files given.

Each batch starts Node, Vitest and its Vite server again, which can instead start [once](#loading-once).

## Loading Once

With `serve: vitest` instead of `run`, each worker starts Vitest once and runs every batch in the same process:

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    serve: vitest
```

- Tasks are test files or directories of test files, or the tests of a file at a line, such as `src/queue.test.ts:12`, which [splitting](#splitting-slow-files) queues.
- Only the tasks that failed fail, not the whole batch. An unhandled error outside tests still fails the batch.
- `serve: vitest --project unit` passes its arguments, such as `--project`, `--testNamePattern` or `--reporter`, to every batch.
- `serve: vitest` runs `node "$BORED_CI_ADAPTERS/vitest.mjs"` with the project's own Vitest. To run it in a subdirectory, write the command out, as in `serve: cd app && node "$BORED_CI_ADAPTERS/vitest.mjs"`.
- Vitest runs each test file in a context of its own, so code that tests need before they load belongs in `setupFiles` in the Vitest configuration rather than in `NODE_OPTIONS`, which reaches only the adapter's process.

This saves starting Node, Vitest and the Vite server for every batch, and transforming the same modules again. Vitest still isolates each test file, unless its configuration turns `isolate` off. Global setup runs once, when the first batch starts.

## Splitting Slow Files

`list: files:60s` queues test files, except the files that took 60 seconds or more in an earlier run, which it queues as their tests, such as `src/queue.test.ts:12`. The coordinator runs `vitest list --json` on those files, and names each test by the line that it starts on, so tests on one line, such as those of `test.each`, are one task. `run: vitest` and `serve: vitest` both run the tests of a file at a line. See [Splitting Slow Files](rspec.md#splitting-slow-files) for how timings decide which files to split.
