# Design

## Why a Tunnel

GitHub Actions jobs cannot reach each other: runners accept no inbound connections, and job outputs are visible only after a job ends. So the coordinator starts Valkey in a container, publishes it on a local port, and opens a TCP tunnel to it, which gives it a public address for as long as the job runs. The default tunnel runs `ssh -R0:127.0.0.1:<port> tcp@a.pinggy.io`, which needs nothing but the runner's `ssh` and prints an address such as `tcp://abc.run.pinggy-free.link:41234`; free Pinggy tunnels close after 60 minutes. The `bore` tunnel downloads bore 0.6.0 and runs `bore local <port> --to <server>`, which logs an address such as `bore.pub:41234`; the public `bore.pub` server has frequent outages, so it suits a bore server you run. The `tunnel` input names a kind, optionally with a server, such as `pinggy` or `bore://bore.example.com`; each kind lives in its own module in `src/tunnels` and is registered in `src/tunnels/index.ts` with its default server and how long its tunnels last. The coordinator reads the address from the tunnel's output. It then uploads that address in an artifact named `<name>-endpoint-<run attempt>`, which workers in the same run can list and download while the coordinator is still running, without a token.

Before publishing the address, the coordinator pings Valkey through the tunnel, so workers only ever see an address that worked. When it fails before then, it uploads its error in the same artifact instead, and workers fail at once with that error rather than waiting for an address.

## Queue

All keys start with the queue's name, `bored-ci` by default.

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
3. The coordinator blocks on `signals`, and on every wake-up or every few seconds puts the tasks of workers whose heartbeat expired back at the front of `queue`. Once as many workers as the `workers` input are done or lost, it succeeds if every task has a final result, and fails otherwise. It writes the summary and stops the tunnel and Valkey.

Test failures fail only worker jobs, where their output is; the coordinator fails only for coordination problems, so a red coordinator means the run is incomplete.
