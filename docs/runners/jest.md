# Jest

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
          list: npx jest --listTests | sed "s|^$PWD/||" | sort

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
          run: npx jest --runTestsByPath
```

`jest --listTests` prints absolute paths, so `sed` makes them relative to the repository, which keeps the summary short. `--runTestsByPath` runs exactly the files given, rather than treating them as patterns that may match others.

To skip installing dependencies in the coordinator, list the files with `find` instead, such as `find src -name '*.test.js' | sort`, as long as it matches the files that Jest would run.
