# Contributing

Thanks for helping. Open an issue to discuss larger changes before sending a pull request.

## Setup and Validation

Install Node 24 or later and Docker, then install dependencies.

```sh
npm install
```

Tests need a Valkey server, on port 6379 by default or on `VALKEY_PORT`, and Docker to start one from the coordinator's code.

```sh
docker run --detach --rm --name valkey --publish 6379:6379 valkey/valkey:9.2
npm test
npm run lint
npm run build
```

- `npm test` runs the tests and reports line and branch coverage in `coverage`; the `Test` workflow uploads it to [Coveralls](https://coveralls.io/github/dblock/bored-ci).
- `npm run test:adapters` runs the tests of the adapters in [`worker/adapters`](worker/adapters), which need no Valkey server, only the test runners that they adapt. Jest and Vitest come with the development dependencies. The RSpec and Minitest tests use the gems in `demo`, so run `bundle install` there first; outside CI, they skip without the gems. `npm run test:adapters -- test/adapters/minitest.test.ts` runs one, and `BUNDLE_GEMFILE` picks other gems, such as `test/bundles/minitest-5/Gemfile` for Minitest 5.
- `npm run lint` type-checks, runs ESLint and Prettier on the code, and runs ESLint on the Markdown with `eslint.config.markdown.mjs`: title-case headings, one source line per paragraph, spelling, links to missing files, and pages that neither README nor AGENTS links to. Add real words that the spelling check rejects to [`.spellcheck.txt`](.spellcheck.txt). `npm run format` fixes what it can.
- `npm run build` bundles each action and the `bored-ci` command into its `dist` directory, and the action at the root of the repository into the root `dist`, all of which Git ignores; the `Package` workflow checks that the build succeeds, then installs the packed npm package in an empty project and runs `bored-ci --version`. The `Demo` and `Root Action Demo` workflows build the actions before they use them, and releases add the bundles in a build commit, as [RELEASING](RELEASING.md) describes.
- [`scripts/logo.ts`](scripts/logo.ts) draws the logo in [`assets/logo.svg`](assets/logo.svg); run `npm run logo` after changing it, since a test fails when the two differ.

TypeScript stays on 6.0 until typescript-eslint supports TypeScript 7.

## Test Runners

A test runner is a file in [`runners`](runners), named by the id that the `list`, `run` and `serve` inputs and `bored-ci init --runner` take, such as [`runners/minitest.yml`](runners/minitest.yml). Adding one needs no code, only the file, a page in [`docs/runners`](docs/runners) whose first YAML block is the recipe that the file renders, and its id in the descriptions of the `run` and `serve` inputs; tests check all three.

| Field    | Required | Description                                                                                                                                                                                                                             |
| -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`   | yes      | The name to show.                                                                                                                                                                                                                       |
| `detect` | yes      | Rules that find the runner in a project's root directory, the first that holds winning: `exists` with files that are all there, `matches` with a regular expression for a file name, or `file` with a regular expression in `mentions`. |
| `list`   | yes      | Commands that print tasks, by the strategy that names them in `list: <strategy>`: `files` is required, and `tests` lists single tests for an adapter that runs them.                                                                    |
| `run`    | yes      | The command that runs a batch, which `run: <id>` names.                                                                                                                                                                                 |
| `serve`  |          | The command that runs the runner's adapter in [`worker/adapters`](worker/adapters), which `serve: <id>` names.                                                                                                                          |
| `setup`  |          | The steps after checkout that the `coordinator` and the `worker` jobs of the recipe need.                                                                                                                                               |

## Tests

Tests live in `test` and run with Vitest against a real Valkey server and real Docker containers, each test isolated under its own key prefix. Endpoint tests pass an in-memory artifact client; the Pinggy test puts a fake `ssh` on the `PATH`; the bore test downloads the real bore release into a temporary tool cache and tunnels to Valkey through a local bore server, so it needs to reach GitHub releases. Command tests call `cli` in temporary directories, and one runs the built bundle as the package `bin`. The adapter tests in `test/adapters` start each adapter with the worker's serve protocol against fixture projects in `test/fixtures`; the `Ruby Adapters` workflow runs each Ruby adapter in its own job, with the Ruby and gems that it needs, against both Minitest 6 and 5, and the `Node Adapters` workflow runs the Jest and Vitest adapters. The action entry points in `src/main` run only end to end in the `Demo` workflow, where a coordinator and three workers run the RSpec specs in [`demo`](demo) through the public tunnel, and in the `Root Action Demo` workflow, which does the same with the action at the root of the repository. Add behavioral tests for new behavior and its errors, and keep coverage of `src` outside `src/main` complete except for defensive fallbacks.

## Benchmarks

[`bench/queue.bench.ts`](bench/queue.bench.ts) measures filling, draining and summarizing the queue against a local Valkey server with Vitest benchmarks, which run on tinybench. Run it with `npm run bench`, given the same Valkey server as the tests, and compare the table before and after a change to the queue or its Lua scripts, quoting both in the pull request. The `Benchmark` workflow runs it once and writes the table to the job summary; it does not fail on slower numbers, since shared runners vary too much.

## Continuous Integration

The `Test`, `Lint` and `Package` workflows run on every pull request and on `main`. Each workflow cancels its superseded pull request runs, but never runs on `main`. Workflow, job and step names use title case. CI also checks workflows with [actionlint](https://github.com/rhysd/actionlint).

## Pull Requests

- Work on a topic branch named `<username>/<topic>`. Split larger changes into small pull requests stacked on each other, each based on the one below it, with one coherent commit each; amend and force-push your own branch with `--force-with-lease` to keep it that way.
- Run the validation above before every push, and update README, DESIGN, the pages in `docs` and the inputs tables when behavior or inputs change.
- Add a line to [CHANGELOG](CHANGELOG.md) for each feature, improvement or fix, linking the pull request.
- Pull requests merge by rebase only; `main` rejects force pushes and deletion, and changes reach it through pull requests, except the commits of the release workflow. Delete merged branches and their worktrees.

See [RELEASING](RELEASING.md) to release.
