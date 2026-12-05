# Cargo

The commands that `list: files` and `run: cargo` name are those of the runner in [`runners/cargo.yml`](../../runners/cargo.yml); a [custom runner](custom.md) changes them.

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

`list: files` is short for `list: cargo test --tests -- --list --format terse | sed -n 's/: test$//p' | sort -u`, and `run: cargo` for `run: cargo test --tests -- --exact`; write a command out to change it, such as to add `--workspace` or `--all-features` before the `--`. The coordinator finds the test runner from the files of the project, as [`bored-ci init`](../cli.md#init) does, and `list: cargo:files` names it where a project has several.

Tasks are single tests rather than files, by the names that `cargo test` prints, such as `queue::tests::takes_a_batch`, since `cargo test` takes names, and `list: tests` lists the same. They are the unit tests and the integration tests in `tests`. A name that two test binaries share is one task, which runs both tests.

The coordinator builds the tests to list them, and each worker builds them once, before its first batch; [`Swatinem/rust-cache`](https://github.com/Swatinem/rust-cache) keeps the build between runs. GitHub's runners come with Rust; add a step that installs a toolchain where the project needs another.

Documentation tests are not tasks, since rustdoc does not run them by exact name. Run them in a job of their own with `cargo test --doc`.
