# Design

## Why a Tunnel

GitHub Actions jobs cannot reach each other: runners accept no inbound connections, and job outputs are visible only after a job ends. So the coordinator starts Valkey in a container, publishes it on a local port, and opens a TCP tunnel to it, which gives it a public address for as long as the job runs. The `tunnel` input names a kind, optionally with a server, such as `pinggy` or `bore://bore.example.com`; each kind lives in its own module in `src/tunnels` and is registered in `src/tunnels/index.ts` with its default server and how long its tunnels last. [Pinggy](docs/tunnels/pinggy.md) and [bore](docs/tunnels/bore.md) describe each kind. The coordinator reads the address from the tunnel's output. It then uploads that address in an artifact named `<name>-endpoint-<run attempt>`, which workers in the same run can list and download while the coordinator is still running, without a token.

The tunnel does not lead to Valkey directly but to a gate in the coordinator, which lets a connection through only when it answers a new challenge with an OIDC token that GitHub issued to a job in the same attempt of the same run, for that challenge alone. Workers connect through a passage on their own runner that answers for them. [Security](docs/security.md) describes the handshake and its limits. Before publishing the address, the coordinator connects to the queue through the tunnel, so workers only ever see an address that worked. The artifact also names the kind of store, so workers connect to it the same way without an input of their own. When the coordinator fails before then, it uploads its error in the same artifact instead, and workers fail at once with that error rather than waiting for an address. When every task has a final result, the coordinator uploads `<name>-done-<run attempt>` before it stops, so a worker that starts later, or loses the queue before it runs anything, exits successfully instead of failing to connect. It also uploads the summary as `<name>-results-<run attempt>`, kept as long as the repository keeps artifacts, which `bored-ci status` reads after the run with a token; failing to upload it is only a warning.

In a later attempt without a coordinator, workers replay the failed tasks from the results of the last attempt with a done artifact; see [Running Jobs Again](docs/failures.md#running-jobs-again).

## Stores

The coordinator and workers use the queue only through the `Queue` interface in `src/queue.ts`. Each kind of store is a module in `src/stores` that implements it, registered in `src/stores/index.ts` with the image and tag the coordinator runs, the port that image listens on, and how to connect. The `store` input names a kind, optionally with another tag of its image, such as `valkey:8.1`; any image runs in a container through `src/stores/container.ts`. [Valkey](docs/stores/valkey.md) is the only store so far.

## Queue

Each store keeps the queue in its own way behind the `Queue` interface; [Valkey](docs/stores/valkey.md#keys) lists the keys it uses and how its Lua scripts keep each step atomic. The steps below name those keys.

## Lifecycle

1. The coordinator runs the list command, orders the tasks by [timings](#timings), starts Valkey, fills the queue, opens the tunnel, and publishes the address.
2. Each worker registers, then takes and runs batches. When the queue is empty but other workers still hold tasks, those tasks come back if their worker is lost or fail with retries left, so one worker, or as many as the `standby` input says, stands by for them until every task has a final result, as does a worker with a task that is being retried; the others stop. A worker fails if any of the tasks it ran failed.
3. The coordinator blocks on `signals`, and on every wake-up or every few seconds puts the tasks of workers whose heartbeat expired back at the front of `queue`. It succeeds once every task has a final result and every worker that registered is done or lost; it reads `done` before `workers`, so a worker that registers or finishes between the two reads makes it wait rather than stop early. Without a final result for every task, it waits for another worker until it times out, since a worker may start late. With the `workers` input, it instead stops once that many workers are done or lost, and fails at once if any task has no final result. It saves timings, writes the summary, and stops the tunnel and Valkey.

Test failures fail only worker jobs, where their output is; the coordinator fails only for coordination problems, so a red coordinator means the run is incomplete. [Failures](docs/failures.md) describes each case.

## Serve

The `run` command starts the test runner for every batch, which pays its start-up, such as loading the application, each time. The `serve` command starts a runner once per worker, which then runs every batch, and reports each task's result.

- **Protocol.** The worker writes each batch to the runner's standard input as a JSON array of tasks on one line, since tasks may hold spaces. The runner replies on file descriptor 3, so its standard output and error stay test output: `ready` once it can take a batch, then for each batch a JSON array of the tasks in it that failed. Tasks not in the batch are ignored. The worker closes standard input when the queue is done and waits for the runner to exit, stopping it after 60 seconds; its exit status is then only a warning.
- **Start-up.** The runner starts while the worker waits for the coordinator, and the worker takes its first batch only once it is ready, so its start-up is not timed as part of that batch. It runs in its own process group, so that stopping it stops whatever it started. It runs with `BORED_CI_SERVE=1` and with `BORED_CI_ADAPTERS` set to the directory of the adapters that come with the worker, such as `rspec.rb` for `serve: rspec`, `minitest.rb` for `serve: minitest`, `jest.mjs` for `serve: jest` and `vitest.mjs` for `serve: vitest`.
- **Failures.** A runner that exits or writes anything but `ready` first fails the worker. One that exits during a batch or replies with anything else fails every task of the batch, and starts again for the next. There is no timeout for a batch, as with `run`.
- **Results.** `COMPLETE` takes the failed tasks of the batch with the batch, and passes or retries each task on its own.

## Performance

Taking a batch and reporting it are one round trip each, so a worker pays two round trips per batch through the tunnel, plus a heartbeat every 10 seconds. Against a local Valkey server, the queue's own cost is under half a millisecond per batch (see `npm run bench` in [CONTRIBUTING](CONTRIBUTING.md#benchmarks)), so the tunnel's latency and the tests themselves dominate. Larger batches cut round trips in proportion, but balance work coarsely at the end of the run, when a worker can be left running a large batch while the others have nothing left. So by default, `batch: auto`, each batch takes a share of the queue that leaves each worker still running about two more batches: the remaining tasks divided by twice the workers not yet done, rounded up, at most 10 or the number given as `auto:<n>`, and at least one. Batches start large and shrink to one task as the queue empties. The `TAKE` script computes the size in the same step that takes the batch, and stops the batch early when its tasks have [timings](#timings) and are slow. Workers not yet done are the larger of the registered workers and the coordinator's `workers` input, less those done: workers start one after another, and the first to register would otherwise take a batch sized for a queue of its own. A number instead of `auto` takes batches of that size.

## Timings

Counting tasks balances workers only when tasks take about as long as each other, and alphabetical order can leave the slowest for last. So with auto and time batches, unless `timings` is `false`, the coordinator learns how long tasks take and uses that in the next run.

- **Measuring.** `TAKE` records when a worker took its batch and `COMPLETE` appends the batch and its elapsed time to `batches`, both with the Valkey server's clock. Batches of lost workers are not timed.
- **Overhead.** Every batch pays to start the test runner. The coordinator fits a line through batch times against batch sizes, by earlier estimates or else by task count, and takes the intercept, clamped between 0 and the shortest batch. With fewer than two sizes, the earlier overhead stands.
- **Estimates.** The rest of each batch's time is split across its tasks in proportion to earlier estimates, or evenly, then averaged with the earlier estimate. Only listed tasks are kept.
- **Storage.** The estimates are saved as `<timings>-<name>.json`, where `<timings>` is `bored-ci-timings` for `true` or the input itself, under the cache key `<timings>-<name>:<run id>-<run attempt>`, and the newest entry with the prefix `<timings>-<name>:` is restored. Inputs cannot hold a colon, so queues never read each other's timings. Cache failures are warnings, and without the cache tasks run in the listed order.
- **Ordering.** Tasks are queued slowest first, unknown tasks get the median, and ties keep the listed order. Retries still come first.
- **Batching.** An auto batch still counts tasks, but stops once its tasks reach the estimated time left divided by twice the workers not yet done: the slowest tasks come first, and would otherwise share the first batches, leaving one worker with most of the run. With equal estimates that is the size by count, and it is never more. A time batch takes tasks while they fit in the estimated time left divided by twice the workers not yet done, but at least the overhead, so short tasks share the runner's start-up; without estimates it counts tasks. Time batches are opt-in because the fitted overhead can come out low when batch sizes and task lengths are correlated, as in a run whose large early batches held short tasks, and then batches come out too small and pay the start-up more often. `src/plan.ts` mirrors both, and tests compare them.

The job summary and `bored-ci status` show the overhead and the slowest tasks; the results artifact holds every estimate. The artifact also holds how long the coordinator took to list the tasks, start the store, open the tunnel, publish its endpoint and wait for the workers, and how long each worker spent on batches, which the workflow benchmark reports.

## Packaging

esbuild bundles each action and the `bored-ci` command with everything they import into one ES module in its `dist` directory, which a release commits on its build commit. The action at the root of the repository, which GitHub Marketplace lists, is a third bundle in the root `dist`: it holds the code of both actions and runs the coordinator when the `list` input is set and a worker when `run` or `serve` is, and its worker finds the adapters in `worker/adapters`. Actions run from that commit without installing anything, and the npm package ships only the command's bundle, so every package is a development dependency and the npm package declares none; the `Package` workflow fails if it does.

## Logo

The logo is a tunnel that tasks leave, fanning out to the workers that run them, in the green of a passing check. [`scripts/logo.ts`](scripts/logo.ts) draws [`assets/logo.svg`](assets/logo.svg); change the script and run `npm run logo` to redraw it, since a test fails when the two differ. [`assets/demo.svg`](assets/demo.svg), the chart in the README [Results](README.md#results), is the [demo](https://github.com/dblock/ci-queue-actions-demo)'s `assets/results.svg` with the bored-ci bar in green; copy it again when the demo's numbers change, and update the table in the README with it.
