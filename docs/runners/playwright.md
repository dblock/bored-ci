# Playwright

The commands on this page come from [`runners/playwright.yml`](../../runners/playwright.yml). To change one, write it out in the workflow, or use a [custom runner](custom.md).

The coordinator lists test files with the configuration of Playwright, and each worker installs the browsers and runs a batch of them:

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
      - run: npx playwright install --with-deps
      - uses: dblock/bored-ci/worker@v0
        with:
          run: playwright
```

- `list: files` runs `npx playwright test --list --reporter=json` and prints the files that it lists, relative to the project and sorted.
- `run: playwright` runs `npx playwright test`.

In a project with several test runners, name this one with `list: playwright:files`. `bored-ci init` detects a `playwright.config` file or `@playwright/test` in `package.json`. A project that also configures Jest or Vitest matches more than one runner, so name Playwright in the workflow as above.

Playwright lists the files, so the coordinator installs the project's dependencies. It does not need the browsers, since listing does not start one. A test file that fails to load fails the listing, and so the coordinator.

## Filters

`playwright test` takes each task as a filter: a regular expression that it matches against the path of each test file. So `a.spec.ts` also runs `b/a.spec.ts`, and `login` runs every file with `login` in its path. Name files so that no path contains another, or [split](#splitting-slow-files) the slow files, whose tasks are not paths.

A task such as `tests/cart.spec.ts:12` runs the test that starts on that line of that file.

Each batch starts Node and Playwright again, with the configuration, the `webServer` if there is one, and the browsers. There is no `serve: playwright`, since Playwright documents a command line and not a way to run test files in a process that stays up, and bored-ci has no adapter that it cannot test. Playwright starts its browsers in new processes for each run anyway. A `webServer` that is slow to start is the cost to watch: start the server in an earlier step and set `reuseExistingServer`, or use larger batches.

## Browsers and System Dependencies

The worker runs `npx playwright install --with-deps`, which downloads the browsers of the installed `@playwright/test` and installs the system packages that they need. It installs the default browsers; name the ones that the projects use, as in `npx playwright install --with-deps chromium`, to save time.

Playwright's documentation does not recommend caching the browsers in `~/.cache/ms-playwright`, since restoring the cache takes about as long as downloading them, and the system packages are not in it. The recipe does not cache them. Each worker downloads them again.

## Workers and Retries

Playwright's `workers` setting runs test files in parallel processes inside one job. bored-ci spreads batches across jobs. They multiply: three jobs with four Playwright workers each run twelve tests at once. Set `workers` in the configuration to what one runner can take, such as `workers: process.env.CI ? 2 : undefined`; too many browsers on a small runner make tests slow and flaky. See [Workers and Processes](../workers.md).

Playwright's own `retries` setting retries a failed test in the same job, and the test is flaky if it then passes, which does not fail `playwright test`. The `retries` input of the coordinator retries the tasks of a failed batch on their own, possibly on another worker. See [Failures](../failures.md#failed-tests).

## Reports and Traces

Each batch is a separate run of Playwright, and each run clears its `outputDir`, `test-results` by default, and the folder of the blob reporter, so the traces and report of a worker's earlier batches would be gone. Give each batch its own blob report instead, which carries the traces and other attachments of its run:

```yaml
- uses: dblock/bored-ci/worker@v0
  with:
    run: PLAYWRIGHT_BLOB_OUTPUT_FILE="blob-report/$(date +%s%N).zip" npx playwright test --reporter=blob
- uses: actions/upload-artifact@v7
  if: ${{ !cancelled() }}
  with:
    name: blob-report-${{ matrix.worker }}
    path: blob-report
    retention-days: 14
```

`PLAYWRIGHT_BLOB_OUTPUT_FILE` names a file, so Playwright does not clear the folder around it, and the worker passes the tasks after the command as arguments. A job that merges the artifacts of the workers then makes one report of the whole run, as Playwright's [sharding guide](https://playwright.dev/docs/test-sharding#merge-reports-in-ci) describes for its shards:

```yaml
merge:
  needs: [worker]
  if: ${{ !cancelled() }}
  runs-on: ubuntu-latest
  steps:
    - uses: actions/checkout@v7
    - uses: actions/setup-node@v7
      with:
        cache: npm
    - run: npm ci
    - uses: actions/download-artifact@v8
      with:
        pattern: blob-report-*
        path: all-blob-reports
        merge-multiple: true
    - run: npx playwright merge-reports --reporter html ./all-blob-reports
    - uses: actions/upload-artifact@v7
      with:
        name: playwright-report
        path: playwright-report
```

Merging two batches' reports into one list was checked with `playwright merge-reports`.

## Demo

The [`Demo Playwright` workflow](../../.github/workflows/demo-playwright.yml) runs the Chromium tests in [`demo/playwright`](../../demo/playwright) on one coordinator and three workers. Two of its files wait for slow reports, and the others take a second or two, as in many end-to-end suites. It runs only on demand. The project is in a subdirectory, so the workflow writes `cd demo/playwright && ...` for its list and run commands, and the project's `npm run list` prints the same files as `list: files`.

## Splitting Slow Files

`list: files:60s` queues test files, except the files that took 60 seconds or more in an earlier run, which it queues as their tests, such as `tests/cart.spec.ts:12`. The coordinator runs `playwright test --list --reporter=json` on those files, and names each test by the line that it starts on, so tests on one line, such as those of a loop, are one task. See [Splitting Slow Files](rspec.md#splitting-slow-files) for how timings decide which files to split.

## Sharding

`playwright test --shard=1/4` gives each job a fixed share of the tests before the run starts, by file, or by test with `fullyParallel`. The shard that gets the slow files finishes last, and the others sit idle. bored-ci hands out batches from a queue as workers become free, and learns task timings between runs, so a worker that finishes early takes more. Test suites with uneven files, as end-to-end suites are, gain most. To compare them on a project, run both and read the time of the slowest job.
