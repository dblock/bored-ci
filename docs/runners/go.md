# Go

The commands that `list: files` and `run: go` name are those of the runner in [`runners/go.yml`](../../runners/go.yml); a [custom runner](custom.md) changes them.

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

`list: files` is short for `list: find . -name '*_test.go' -not -path './vendor/*' -exec dirname {} \; | sort -u`, and `run: go` for `run: go test`; write a command out to change it. The coordinator finds the test runner from the files of the project, as [`bored-ci init`](../cli.md#init) does, and `list: go:files` names it where a project has several.

Tasks are package directories, such as `./internal/queue`, which `go test` takes as arguments. The coordinator needs no Go, since `find` lists them; with Go set up in the coordinator, `go list ./...` lists every package instead, including those without tests.
