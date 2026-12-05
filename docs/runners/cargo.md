# Cargo

The commands on this page come from [`runners/cargo.yml`](../../runners/cargo.yml). To change one, write it out in the workflow, or use a [custom runner](custom.md).

The coordinator lists the tests of a Rust project, and each worker runs a batch of them with `cargo test`:

```yaml
permissions:
  contents: read
  id-token: write

jobs:
  coordinator:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: Swatinem/rust-cache@v2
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
      - uses: Swatinem/rust-cache@v2
      - uses: dblock/bored-ci/worker@v0
        with:
          run: cargo
```

- `list: files` runs `cargo test --tests -- --list --format terse | sed -n 's/: test$//p' | sort -u`.
- `run: cargo` runs `cargo test --tests -- --exact`.

Write a command out to change it, such as to add `--workspace` or `--all-features` before the `--`. In a project with several test runners, name this one with `list: cargo:files`.

Tasks are single tests rather than files, such as `queue::tests::takes_a_batch`, since `cargo test` takes names; `list: tests` lists the same. They are the unit tests and the integration tests in `tests`. Two tests with the same name in different test binaries are one task, which runs both.

The coordinator builds the tests to list them, and each worker builds them before its first batch; [`Swatinem/rust-cache`](https://github.com/Swatinem/rust-cache) keeps the build between runs. GitHub's runners come with Rust, so install a toolchain only when the project needs another.

Documentation tests are not tasks. Run them in a job of their own with `cargo test --doc`.
