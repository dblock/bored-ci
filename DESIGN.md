# Design

## Why a Tunnel

GitHub Actions jobs cannot reach each other: runners accept no inbound connections, and job outputs are visible only after a job ends. So the coordinator starts Valkey in a container, publishes it on a local port, and opens a TCP tunnel to it, which gives it a public address for as long as the job runs. The default tunnel runs `ssh -R0:127.0.0.1:<port> tcp@a.pinggy.io`, which needs nothing but the runner's `ssh` and prints an address such as `tcp://abc.run.pinggy-free.link:41234`; free Pinggy tunnels close after 60 minutes. The `bore` tunnel downloads bore 0.6.0 and runs `bore local <port> --to <server>`, which logs an address such as `bore.pub:41234`; the public `bore.pub` server has frequent outages, so it suits a bore server you run. The `tunnel` input names a kind, optionally with a server, such as `pinggy` or `bore://bore.example.com`; each kind lives in its own module in `src/tunnels` and is registered in `src/tunnels/index.ts` with its default server and how long its tunnels last. The coordinator reads the address from the tunnel's output. It then uploads that address in an artifact named `<name>-endpoint-<run attempt>`, which workers in the same run can list and download while the coordinator is still running, without a token.

Before publishing the address, the coordinator connects to the queue through the tunnel, so workers only ever see an address that worked. The artifact also names the kind of store, so workers connect to it the same way without an input of their own. When it fails before then, it uploads its error in the same artifact instead, and workers fail at once with that error rather than waiting for an address. When every task has a final result, the coordinator uploads `<name>-done-<run attempt>` before it stops, so a worker that starts later, or loses the queue before it runs anything, exits successfully instead of failing to connect.

## Stores

The coordinator and workers use the queue only through the `Queue` interface in `src/queue.ts`. Each kind of store is a module in `src/stores` that implements it, registered in `src/stores/index.ts` with the image and tag the coordinator runs, the port that image listens on, and how to connect. The `store` input names a kind, optionally with another tag of its image, such as `valkey:8.1`; any image runs in a container through `src/stores/container.ts`. Valkey is the only store so far.

## Queue

The Valkey store keeps the queue in these keys, which all start with the queue's name, `bored-ci` by default.

| Key                  | Type    | Holds                                                                         |
| -------------------- | ------- | ----------------------------------------------------------------------------- |
| `queue`              | list    | Tasks not yet taken, in the order the list command printed them.              |
| `retry`              | list    | Failed tasks waiting to be retried, taken one at a time before `queue`.       |
| `inflight:<id>`      | list    | Tasks that worker `<id>` took and has not reported.                           |
| `results`            | hash    | Each task's result: `passed`, `failed`, `flaky` or `retrying`.                |
| `attempts`           | hash    | How many times each task failed.                                              |
| `total`, `completed` | strings | The number of tasks, and of those with a final result.                        |
| `options`            | hash    | `batch-size` and `retries`, which workers read.                               |
| `sequence`           | string  | The last worker id.                                                           |
| `workers`, `done`    | sets    | Registered workers, and those that finished or were lost.                     |
| `worker:<id>`        | hash    | A worker's job, runner, status, and start and finish times.                   |
| `worker:<id>:tasks`  | list    | Every task that a worker reported.                                            |
| `heartbeat:<id>`     | string  | Expires 30 seconds after the worker's last heartbeat, sent every 10 seconds.  |
| `signals`            | list    | Worker ids pushed when a worker finishes or is lost, to wake the coordinator. |

Lua scripts keep each step atomic. Taking a batch moves tasks from `retry` or `queue` to the worker's `inflight` list. Reporting a batch removes each task from `inflight` and records it only if it was there, so a late report from a worker whose tasks were already handed to another worker is ignored. A failed task goes to `retry` while it has retries left, and is otherwise final.

## Lifecycle

1. The coordinator runs the list command, starts Valkey, fills the queue, opens the tunnel, and publishes the address.
2. Each worker registers, then takes and runs batches. When the queue is empty but other workers still hold tasks, it waits, since those tasks come back if their worker is lost or fail with retries left. It stops once every task has a final result, and fails if any of the tasks it ran failed.
3. The coordinator blocks on `signals`, and on every wake-up or every few seconds puts the tasks of workers whose heartbeat expired back at the front of `queue`. It succeeds once every task has a final result and every worker that registered is done or lost; it reads `done` before `workers`, so a worker that registers or finishes between the two reads makes it wait rather than stop early. Without a final result for every task, it waits for another worker until it times out, since a worker may start late. With the `workers` input, it instead stops once that many workers are done or lost, and fails at once if any task has no final result. It writes the summary and stops the tunnel and Valkey.

Test failures fail only worker jobs, where their output is; the coordinator fails only for coordination problems, so a red coordinator means the run is incomplete.

## Performance

Taking a batch and reporting it are one round trip each, so a worker pays two round trips per batch through the tunnel, plus a heartbeat every 10 seconds. Against a local Valkey server, the queue's own cost is under half a millisecond per batch (see `npm run bench` in [CONTRIBUTING](CONTRIBUTING.md#benchmarks)), so the tunnel's latency and the tests themselves dominate. Raising `batch-size` cuts round trips in proportion, at the cost of coarser balancing at the end of the run.

## Logo

The logo is a tunnel that tasks leave, fanning out to the workers that run them, in the green of a passing check. [`scripts/logo.ts`](scripts/logo.ts) draws [`assets/logo.svg`](assets/logo.svg); change the script and run `npm run logo` to redraw it, since a test fails when the two differ.
