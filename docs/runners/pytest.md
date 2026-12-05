# pytest

The commands that `list: files` and `run: pytest` name are those of the runner in [`runners/pytest.yml`](../../runners/pytest.yml); a [custom runner](custom.md) changes them.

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
