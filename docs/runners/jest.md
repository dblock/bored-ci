# Jest

The commands on this page come from [`runners/jest.yml`](../../runners/jest.yml). To change one, write it out in the workflow, or use a [custom runner](custom.md).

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

- `list: files` runs `npx jest --listTests | sed "s|^$PWD/||" | sort`.
- `run: jest` runs `npx jest --runTestsByPath`.

In a project with several test runners, name this one with `list: jest:files`.

Jest lists the files, so the coordinator installs the project's dependencies. To skip that, list them with `find`, such as `list: find src -name '*.test.js' | sort`, as long as it matches the files that Jest would run.

Each batch starts Node and Jest again, which can instead start [once](#loading-once).

## Loading Once

With `serve: jest` instead of `run`, each worker starts Node and Jest once and runs every batch in the same process:

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    serve: jest
```

- Only the test files that failed fail, not the whole batch. An error outside test files, such as in a global setup, still fails the batch.
- `serve: jest --ci` passes its arguments, such as `--ci`, `--runInBand` or `--testNamePattern`, to every batch.
- `serve: jest` runs `node "$BORED_CI_ADAPTERS/jest.mjs"` with the project's own Jest. To run it in a subdirectory, write the command out, as in `serve: cd app && node "$BORED_CI_ADAPTERS/jest.mjs"`.
- Jest runs each test file in a context of its own, so code that tests need before they load belongs in `setupFiles` in the Jest configuration, which every batch runs, rather than in `NODE_OPTIONS`, which reaches only the adapter's process.

This saves starting Node and Jest for every batch. Jest still loads each test file and the modules it requires afresh, and global setup and teardown run for every batch.
