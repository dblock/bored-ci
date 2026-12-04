# Command

The [`bored-ci`](https://www.npmjs.com/package/bored-ci) npm package installs a `bored-ci` command that helps set up and check a project's workflow. Run it with `npx bored-ci <command>`, or add it to a project with `npm install --save-dev bored-ci`. `bored-ci <command> --help` lists each command's options.

## Init

`bored-ci init` writes `.github/workflows/bored-ci.yml`, a workflow that runs the project's tests across worker jobs on pushes to the default branch and on pull requests, with the recipe for its test runner from [RSpec](runners/rspec.md), [Jest](runners/jest.md), [pytest](runners/pytest.md) or [Go](runners/go.md).

```console
$ npx bored-ci init
Detected RSpec (Gemfile and spec).
Wrote .github/workflows/bored-ci.yml, which runs the tests on 3 worker(s) with batch auto (up to 10) on pushes to main and on pull requests.
```

It detects the runner from files in the current directory: a `Gemfile` and a `spec` directory for RSpec, a Jest configuration or `jest` in `package.json` for Jest, a pytest configuration or `pytest` in `pyproject.toml`, `requirements.txt` or `setup.cfg` for pytest, and `go.mod` for Go. When it finds none or more than one, pass `--runner`.

| Option      | Default                          | Description                                                                |
| ----------- | -------------------------------- | -------------------------------------------------------------------------- |
| `--runner`  | detected                         | The test runner: `rspec`, `jest`, `pytest` or `go`.                        |
| `--workers` | `3`                              | The number of worker jobs.                                                 |
| `--batch`   | `auto`                           | The coordinator's [`batch`](../README.md#coordinator) input.               |
| `--branch`  | the repository's default branch  | The branch that pushes run the workflow on.                                |
| `--output`  | `.github/workflows/bored-ci.yml` | Where to write the workflow, or `-` to print it.                           |
| `--force`   |                                  | Overwrite an existing workflow; without it, `init` refuses to replace one. |

The workflow is a starting point: adjust its setup steps, such as the Ruby, Node, Python or Go version and how dependencies install, to match the project.
