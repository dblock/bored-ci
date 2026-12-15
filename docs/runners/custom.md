# Custom Runners

bored-ci knows the usual commands of [RSpec](rspec.md), [Minitest](minitest.md), [Jest](jest.md), [Vitest](vitest.md), [pytest](pytest.md), [Go](go.md), [Cargo](cargo.md) and [Playwright](playwright.md), so that a workflow says `list: files` and `run: rspec`. A project adds a custom runner, or changes one of these, with a file that the `runner` input of the coordinator and the workers names. The runners that come with bored-ci are files in the same format, in [`runners`](../../runners), such as [`runners/minitest.yml`](../../runners/minitest.yml), and make good starting points.

```yaml
# ci/mocha.yml
name: Mocha
list:
  files: find test -name '*.test.js' | sort
  suites: ls -d test/*/
run: npx mocha
setup:
  worker:
    - uses: actions/setup-node@v7
      with:
        cache: npm
    - run: npm ci
```

The name of the file is the id of the runner, here `mocha`. A workflow then names Mocha as it would a runner that comes with bored-ci, in both jobs, which need the checkout to read the file.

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
          runner: ci/mocha.yml
          list: files

  worker:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        worker: [1, 2, 3]
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          cache: npm
      - run: npm ci
      - uses: dblock/bored-ci/worker@v0
        with:
          runner: ci/mocha.yml
          run: mocha
```

- `list: files` runs the `files` command of the custom runner, whichever runners the project's files show, and `list: suites` its `suites` command. `list: mocha:files` and `list: rspec:files` still name a runner.
- `run: mocha` runs `npx mocha` with each batch of tasks as arguments, and `serve: mocha` would run the `serve` command of a runner that has one.
- `npx bored-ci init --runner ci/mocha.yml` writes this workflow, with the `setup` steps. The [`bored-ci` command](../cli.md) reads the `runner` input from the workflow, or takes `--runner`.

## Where the File Lives

The `runner` input is a path, with or without `.yml`. bored-ci looks for it in the working directory, then in the root of the repository, then in `.github/bored-ci/runners` in the root, and takes the first file that exists. So `runner: mocha` finds `.github/bored-ci/runners/mocha.yml`, and `runner: ci/mocha.yml` finds the file above. It fails with the files that it looked for when there is none, and with what is wrong with a file that is not a valid runner.

A file with the id of a runner that comes with bored-ci replaces it, for example `ci/rspec.yml` to list the specs of another directory.

## Format

| Field       | Required | Description                                                                                                                                                                                                                                                                                                                                |
| ----------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`      | yes      | The name to show.                                                                                                                                                                                                                                                                                                                          |
| `detect`    |          | Rules by which `list: files` and `bored-ci init` find the runner in a project's root directory, which a custom runner does not need: the first that holds winning: `exists` with files that are all there, `matches` with a regular expression for a file name, or `file` with a regular expression in `mentions`.                         |
| `list`      | yes      | Commands that print tasks, by the strategy that names them in `list: <strategy>`: `files` is required, and `tests` lists single tests.                                                                                                                                                                                                     |
| `default`   |          | The strategy that the recipe lists with, `files` unless given; with another, such as `tests`, the recipe runs with `serve` when the runner has it.                                                                                                                                                                                         |
| `run`       | yes      | The command that runs a batch, which `run: <id>` names.                                                                                                                                                                                                                                                                                    |
| `reproduce` |          | The command that runs tasks again with the seed that the runner's adapter ordered them with, with the tasks in place of `{tasks}` and the seed in place of `{seed}`, such as `bundle exec rspec {tasks} --seed {seed}`, to [reproduce failures](../failures.md#reproducing-failures); without it, the `run` command followed by the tasks. |
| `split`     |          | The command that prints the single tests of the files that it takes as arguments, as `"$@"`, one per line, for [`list: files:60s`](rspec.md#splitting-slow-files). A test is named after its file and then a `[` or a `:`, such as `spec/user_spec.rb[1:2]` or `test/user_test.rb:test_name`, and a file that it prints as is stays whole. |
| `serve`     |          | The command that runs the runner's adapter in [`worker/adapters`](../../worker/adapters), which `serve: <id>` names.                                                                                                                                                                                                                       |
| `setup`     |          | The steps after checkout that the `coordinator` and the `worker` jobs of the recipe need.                                                                                                                                                                                                                                                  |

A `serve` command that reads `$BORED_CI_ADAPTERS` runs an adapter that comes with the worker, such as `bundle exec ruby "$BORED_CI_ADAPTERS/rspec.rb"`; a custom runner otherwise serves with a script of its own that speaks the [serve protocol](../../DESIGN.md#serve). Such a script replies on file descriptor 3, except on Windows runners, where the worker sets `BORED_CI_REPLIES` to an address such as `127.0.0.1:50123` and the script replies on a connection to it instead. A script that knows how long each task took replies with an object such as `{"failed":["a"],"seconds":{"a":1.5,"b":0.2}}` rather than an array of the failed tasks, so the coordinator learns more precise [timings](../../DESIGN.md#timings). One that orders tests at random adds the seed, as in `{"failed":["a"],"seed":4321}`, which the runner's `reproduce` command takes.

See [Contributing](../../CONTRIBUTING.md#test-runners) to add a runner to [`runners`](../../runners) for everyone.
