# Go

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
          list: find . -name '*_test.go' -not -path './vendor/*' -exec dirname {} \; | sort -u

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
          run: go test
```

Tasks are package directories, such as `./internal/queue`, which `go test` takes as arguments. The coordinator needs no Go, since `find` lists them; with Go set up in the coordinator, `go list ./...` lists every package instead, including those without tests.
