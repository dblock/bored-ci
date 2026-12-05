# pytest

The commands that `list: files`, `list: tests` and `run: pytest` name are those of the runner in [`runners/pytest.yml`](../../runners/pytest.yml); a [custom runner](custom.md) changes them.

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

`list: files` is short for `list: find tests -name 'test_*.py' | sort`, and `run: pytest` for `run: pytest`; write a command out to change it. The coordinator finds the test runner from the files of the project, as [`bored-ci init`](../cli.md#init) does, and `list: pytest:files` names it where a project has several.

The coordinator needs no Python, since `find` lists the files; match the pattern to the `python_files` setting when the project changes it. `pytest` exits with an error when it collects no tests, so list only files that hold tests.

## Single Tests

A slow test file keeps one worker busy while the others run out of work, since a file is the smallest task. With `list: tests`, a task is one test, by the id that pytest gives it, such as `tests/test_user.py::test_name`, so workers share the tests of a slow file, and timings are kept for each test, so the slowest run first. pytest lists the tests, so the coordinator needs Python and the project's packages, as the workers do:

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

`list: tests` runs `pytest --collect-only -q` and prints the id of each test, with one for each set of parameters of a parametrized test. It imports every test file, and fails with what pytest printed when one does not import or when there are no tests. It reads the quiet output of pytest, so a project whose `addopts` raise the verbosity, such as with `-v`, needs a command of its own. Workers run the ids with `run: pytest`, which takes them as it takes files.
