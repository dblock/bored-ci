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
- `run: go` runs `go test`.

In a project with several test runners, name this one with `list: go:files`.

Tasks are package directories, such as `./internal/queue`. The coordinator needs no Go, since `find` lists them. With Go set up in the coordinator, `list: go list ./...` lists every package instead, including those without tests.
