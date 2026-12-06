# pytest

The commands on this page come from [`runners/pytest.yml`](../../runners/pytest.yml). To change one, write it out in the workflow, or use a [custom runner](custom.md).

The coordinator lists test files, and each worker runs a batch of them with `pytest`:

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
      - uses: actions/setup-python@v7
        with:
          python-version: '3.x'
          cache: pip
      - run: pip install -r requirements.txt
      - uses: dblock/bored-ci/worker@v0
        with:
          run: pytest
```

- `list: files` runs `find tests -name 'test_*.py' | sort`.
- `run: pytest` runs `pytest` with the batch as arguments.

In a project with several test runners, name this one with `list: pytest:files`.

The coordinator needs no Python, since `find` lists the files. When the project changes the `python_files` setting, list with a command that matches it. List only files that hold tests, since `pytest` fails a batch in which it finds none.

## Single Tests

A slow test file keeps one worker busy while the others run out of work. With `list: tests`, a task is one test, such as `tests/test_user.py::test_name`, so workers share the tests of a slow file, and the slowest tests run first. pytest lists the tests, so the coordinator needs Python and the project's packages:

```yaml
- uses: actions/setup-python@v7
  with:
    python-version: '3.x'
    cache: pip
- run: pip install -r requirements.txt
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: tests
```

- `list: tests` runs `pytest --collect-only -q`, which imports every test file. A parametrized test is one task for each set of parameters.
- It fails when a file does not import or when there are no tests.
- It reads the quiet output of pytest, so a project whose `addopts` raise the verbosity, such as with `-v`, needs a list command of its own.
- Workers need no change: `run: pytest` takes tests as it takes files.

## Splitting Slow Files

`list: files:60s` queues test files, except the files that took 60 seconds or more in an earlier run, which it queues as their tests, as `list: tests` names them. The coordinator runs `pytest --collect-only -q` on those files only, so it needs Python and the project's packages, but imports only those files. See [Splitting Slow Files](rspec.md#splitting-slow-files) for how timings decide which files to split.
