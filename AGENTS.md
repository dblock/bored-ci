# Working on bored-ci

Read [CONTRIBUTING](CONTRIBUTING.md) for commands and pull request rules and [DESIGN](DESIGN.md) for the queue protocol before changing behavior.

## Purpose

bored-ci distributes tests across GitHub Actions jobs from a queue that a coordinator job runs in a container, and that workers reach through a TCP tunnel or the run's artifacts. It needs no service outside GitHub Actions, except the tunnel when it uses one. It does not run tests itself and keeps no state between runs except task timings in the Actions cache.

## Layout

The actions:

- `coordinator/action.yml` and `worker/action.yml` are the two JavaScript actions. Each runs a bundle in its `dist`, built from `src/main`.
- `action.yml` at the root is the action that GitHub Marketplace lists, with the inputs of both. Its bundle in the root `dist`, built from `src/main/index.ts`, runs the coordinator when `list` is set and a worker when `run` or `serve` is.
- The bundles are not committed. Each release tags a build commit that adds them, as [RELEASING](RELEASING.md) describes.

The source:

- `src/queue.ts` is the `Queue` interface, and `WorkerQueue` is the part of it that workers call.
- `src/stores` holds the stores that implement it and the container that runs them. The memory store runs none: it keeps the queue in the coordinator's process, and `src/stores/wire.ts` serves it to workers through a tunnel, a line of JSON for each call and each answer.
- `src/forward.ts` keeps the local port that a tunnel leads to, and passes its connections on to the store's container once Docker gave that a port. Never choose a port and release it for a service to bind later, since another process can take it.
- `src/artifact-transport.ts` is `tunnel: artifacts`: it carries the calls of workers to the coordinator's store, and its answers back, in the run's artifacts. Every other tunnel and the channel come from the `actions-tunnel` dependency.
- `src/plan.ts` estimates batches with the formulas of the Valkey store's `TAKE` script, by count and by time. Change both together, as tests compare them.
- `src/timings.ts` learns task timings from a run's batches, and `src/history.ts` caches them between runs.
- `src/cli.ts` is the `bored-ci` command, with a module per subcommand in `src/cli`.
- `src/local-worker.ts` is `bored-ci work`, with its directories and commands in `src/work-setup.ts` and its GitHub REST calls in `src/github.ts`.
- `runners` holds a file for each test runner: how to detect it, its list, run and serve commands, and the steps that set it up. `src/runner-files.ts` reads them for the build and the tests, which compile them into `src/runners.ts`. That module renders the workflow recipes and reads the custom runner that the `runner` input names.
- `worker/adapters` holds the adapters that `serve` runs.

The documentation, in `docs`:

- `docs/configuration.md` has the inputs.
- There are guides to workers and processes, to several queues, and to failures.
- `docs/stores` has a page for each store, `docs/tunnels` one for each tunnel, and `docs/runners` one for each test runner. Add a page with each new store or tunnel.

The tests and demos:

- `test` holds the Vitest tests.
- `test/main` runs the action entry points with `test/helpers/actions.ts`.
- `test/adapters` tests the adapters.
- `bench` is the queue benchmark.
- `demo` holds the RSpec specs that the `Demo` workflow runs end to end.
- `demo/playwright` is a project of Chromium tests against a small app, which the `Demo Playwright` workflow runs on demand.
- `demo/local-worker` is a project of Vitest files with uneven run times, which the `Demo Local Worker` workflow runs on demand for a laptop to join with `bored-ci work`. `docs/media/local-worker` holds the vhs script that records that.
- `scripts/logo.ts` draws `assets/logo.svg`.

## Invariants

The queue:

- Keep queue state changes atomic in Lua scripts in `src/stores/valkey.ts`, and update the key table in [Valkey](docs/stores/valkey.md#keys) when keys change.
- Add a store as a module in `src/stores` that implements `Queue` from `src/queue.ts`, and register it in `src/stores/index.ts`.
- Through the wire of the memory store, as through the artifacts, workers may call the methods of `WorkerQueue` and `WorkerRegistry` and no others, and a call that comes again with the same id runs once.
- Every store passes the same tests in `test/queue.test.ts` and `test/queues.test.ts`. Change `src/stores/memory.ts` together with the Lua scripts, so that the stores keep behaving alike.
- Test failures fail only worker jobs. The coordinator fails only for coordination problems, such as a timeout or tasks that never ran.
- An optional worker, such as the local worker, counts toward neither the workers that the coordinator waits for nor `workers`, and never stands by. Keep it out of every count of workers in `progress`, the Lua scripts and the coordinator. Keep its failures reported by the coordinator, since no job reports them.

The channel and the tunnels:

- They are the `actions-tunnel` library, and new tunnels belong there. Keep queue code out of it.
- Use it only through `hostChannel`, `joinChannel`, `joinOutside`, `sshAnswer` and the endpoint functions, with the service named `store` and the scope `bored-ci` in `src/endpoint.ts`.
- Only add fields to the endpoint artifact.
- Add one to `PROTOCOL` in `src/endpoint.ts` with every change to the calls of the queue, their arguments or answers, or the keys of the store that a worker or coordinator of the protocol before would not understand. Workers fail on a coordinator of another protocol.
- When a worker can fall back on what it did before, announce the change in the endpoint artifact instead, as `heartbeats: apart` and `copies: once` do, and have the worker do the new thing only when the endpoint says so. Test both. List each announcement in [DESIGN](DESIGN.md), and take them all out with the change that next raises `PROTOCOL`.
- Pin `actions-tunnel` to an exact released version, and update it with `npm install --save-exact --save-dev actions-tunnel@<version>`. Describe changes of its handshake in [Security](docs/security.md) and [Channel](docs/channel.md).
- Never fall back to an open queue without a warning. The library's gate guards every connection through the tunnel unless `auth` is `none`, and its private keys never cross the tunnel and are never logged or published. Keep the opening statement of [Security](docs/security.md) true.
- Never print or publish anything that would let others reach the queue beyond its address, and keep tunnel processes from reading the runner's own SSH keys or agent.

The artifacts transport:

- No two jobs ever upload an artifact under one name, since GitHub does not stop them. Each worker uploads its calls under names of its own, and only the coordinator uploads replies.
- Workers may call the methods of `WorkerQueue` and `WorkerRegistry` in `src/queue.ts` and no others. Put a method there only when a worker needs it.
- Keep every job within the 500 artifacts that it may upload, as [Artifacts](docs/tunnels/artifacts.md#limitations) describes.
- A worker uploads each heartbeat in an artifact of its own, without waiting for it or for its other calls, so that an upload that hangs holds no heartbeat back. Keep heartbeats out of the ordered calls, and never let one fail the worker.
- The coordinator takes no worker for lost while it is behind on the calls of workers, since a heartbeat that it has yet to run is no missing heartbeat. Keep `caughtUp` between `requeueLost` and the transport.
- Keep the run within the 1,000 artifacts that GitHub lists: the coordinator deletes each call once it has run it, and fails with the reason when the run has them all.

The local worker, `bored-ci work`, runs the code of a commit on a person's machine:

- Keep forks and other repositories refused.
- Keep the printing of the repository, commit and command before it runs.
- Keep the minimal environment, which `--before`, `--setup` and `--teardown` use too.
- Keep the filter of runs that defaults to the user's own pull requests.
- With `--workers`, each worker needs its own checkout directory, home, registration and failure.
- It deletes only directories that carry the `.bored-ci-work` marker, and refuses a root that is `/`, the home directory or the current directory.
- The teardown always runs.
- It never counts toward the coordinator's `workers`.
- Keep [Local Workers](docs/local-workers.md) true when any of this changes.

Test runners:

- Add a test runner as `runners/<id>.yml` and a page in `docs/runners`, with no code unless it has an adapter in `worker/adapters`.
- Keep the recipe that its file renders identical to the YAML in its page, and link the page to the file, which a test checks.
- Name it in the descriptions of the `run` and `serve` inputs.
- Change the format of these files together with [Custom Runners](docs/runners/custom.md), since projects write them too.
- Every runner needs `describeRunner` tests in `test/adapters/<id>.test.ts`, which run its list and run commands with the real test runner.
- Every runner needs a matrix entry with `test: <id>` in an `adapters-*.yml` workflow (`Ruby Adapters`, `Node Adapters`, `Python Adapters`, `Go Adapters`, `Rust Adapters`), which a test checks.

Inputs and messages:

- Keep the inputs tables in `docs/configuration.md` in step with `coordinator/action.yml` and `worker/action.yml`, and the inputs of the root `action.yml` in step with both, which a test checks.
- Messages are full sentences ending with a period.
- The actions run on the runner's Node 24. Do not add a step to the actions that installs Node.

## Validation

Run these before every commit:

```sh
npm run lint
npm test
npm run build
```

- `npm test` needs a Valkey server and Docker (see CONTRIBUTING), and reports coverage.
- After changing an adapter, also run `npm run test:adapters`, which needs `bundle install` in `demo` for the Ruby adapters.
- Add behavioral tests for new behavior and errors.
- Aim for full coverage of `src`, including the action entry points in `src/main`, which the tests in `test/main` run in the test process. Explain any remaining gap in the pull request.

## Pull Requests

Follow [CONTRIBUTING](CONTRIBUTING.md#pull-requests): topic branches, small stacked pull requests, one commit each, rebase merges only, and a changelog entry. Disclose AI authorship in pull request descriptions and comments. Never push to `main`, force-push it, publish releases, or move tags unless the maintainer explicitly asks; see [RELEASING](RELEASING.md).
