# Go

The commands on this page come from [`runners/go.yml`](../../runners/go.yml). To change one, write it out in the workflow, or use a [custom runner](custom.md).

The coordinator lists the packages that have tests, and each worker runs a batch of them with `go test`:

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
      - uses: actions/setup-go@v7
        with:
          go-version-file: go.mod
      - uses: dblock/bored-ci/worker@v0
        with:
          run: go
```

- `list: files` runs `find . -name '*_test.go' -not -path './vendor/*' -exec dirname {} \; | sort -u`.
- `run: go` runs `go test` on the packages of a batch. It runs a task that names a test, such as `./internal/queue:TestTakes`, with `go test ./internal/queue -run '^(TestTakes)$'`, one `go test` for the named tests of each package.

In a project with several test runners, name this one with `list: go:files`.

Tasks are package directories, such as `./internal/queue`. The coordinator needs no Go, since `find` lists them. With Go set up in the coordinator, `list: go list ./...` lists every package instead, including those without tests.

## Splitting Slow Packages

`list: files:60s` queues packages, except the packages that took 60 seconds or more in an earlier run, which it queues as their tests, such as `./internal/queue:TestTakes`. The coordinator runs `go test -list .` on those packages, so it needs Go, set up as in the worker, and compiles only those packages. A test is one task, with the tests that it runs with `t.Run`. See [Splitting Slow Files](rspec.md#splitting-slow-files) for how timings decide which packages to split.
