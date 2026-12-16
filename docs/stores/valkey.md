# Valkey

[Valkey](https://valkey.io) is the default store; the other is [memory](memory.md), which runs no container. The coordinator runs the `valkey/valkey:9.2-alpine` image with Docker, half the download of the Debian one, so it needs a Linux runner with Docker, such as `ubuntu-latest`. It publishes the Valkey port only on the runner's loopback interface, and workers reach it through the tunnel or the run's [artifacts](../tunnels/artifacts.md), [Pinggy](../tunnels/pinggy.md) or [bore](../tunnels/bore.md).

## Configuration

To run another tag of the image, add it to the `store` input of the coordinator:

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    store: valkey:8.1
```

To pull the image from another registry than Docker Hub, such as a mirror, or to run an image of your own, give the whole image after `valkey=`:

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    store: valkey=public.ecr.aws/valkey/valkey:9.2-alpine
```

Workers need no input of their own: the coordinator publishes the kind of store with its address.

## Security

Valkey runs without a password, behind the coordinator's gate. The gate lets a connection through only when it proves that it comes from a job of the same run; see [Security](../security.md). Without a gate, anyone who learns the tunnel's address can read and change the queue while the run lasts. That is so with `auth: none`, and in a pull request from a fork on a runner that has no Actions cache. Do not run untrusted code or keep secrets in the queue.

## Keys

The queue's keys all start with the queue's name, `bored-ci` by default. A queue that workers name with the `queue` input has the keys of its own under `<name>/<queue>`, and the coordinator's registry of those queues is under `<name>//registry`, where no queue's keys are: the `joined` set of the queues that workers asked for, the `settings` hash of what the first worker of each gave for its `workers`, `batch`, `retries`, `bail` and `standby` inputs, as JSON, the `ready` set of those that the coordinator has filled, the `limit` from the `queues` input, and `finished` once no more may join.

| Key                  | Type       | Holds                                                                                                                                                                                                                                                         |
| -------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queue`              | list       | Tasks not yet taken, in the order the list command printed them.                                                                                                                                                                                              |
| `retry`              | list       | Failed tasks waiting to be retried, taken one at a time before `queue`.                                                                                                                                                                                       |
| `inflight:<id>`      | list       | Tasks that worker `<id>` took and has not reported.                                                                                                                                                                                                           |
| `results`            | hash       | Each task's result: `passed`, `failed`, `flaky` or `retrying`.                                                                                                                                                                                                |
| `attempts`           | hash       | How many times each task failed.                                                                                                                                                                                                                              |
| `total`, `completed` | strings    | The number of tasks, and of those with a final result.                                                                                                                                                                                                        |
| `failures`           | string     | The number of tasks that finally failed.                                                                                                                                                                                                                      |
| `stopped`            | string     | Set to `failures` when it reaches `bail`, after which workers take no tasks.                                                                                                                                                                                  |
| `options`            | hash       | `batching` (`auto`, `time` or `fixed`), `batch` and `retries`, read by workers, `workers`, `bail` and `standby` when set, `overhead` with timings, and `jobs`, the size of a worker's matrix.                                                                 |
| `estimates`          | hash       | Each task's estimated milliseconds.                                                                                                                                                                                                                           |
| `estimated`          | string     | The estimated milliseconds left in `queue`.                                                                                                                                                                                                                   |
| `started`            | hash       | When each process of a worker took its batch, in server milliseconds, by `<id>` for the first process of worker `<id>` and `<id>:<n>` for process `<n>`, with `~1` after either for the batch that the process took in its second slot, while it ran another. |
| `taken`              | hash       | The last batch that each process of a worker took, as JSON with the token of its request, under the same fields as `started`.                                                                                                                                 |
| `batches`            | list       | Each reported batch's tasks and milliseconds, as JSON.                                                                                                                                                                                                        |
| `sequence`           | string     | The last worker id.                                                                                                                                                                                                                                           |
| `workers`, `done`    | sets       | Registered workers, and those that finished or were lost.                                                                                                                                                                                                     |
| `processes`          | hash       | How many processes each worker that is not in `done` runs batches in.                                                                                                                                                                                         |
| `optional`           | set        | The ids of the optional workers, which `progress` leaves out of the registered and done workers, and which the `TAKE` script leaves out of the workers that are done.                                                                                         |
| `worker:<id>`        | hash       | A worker's job, runner, status, and start and finish times, its `processes` when it runs several, and `optional` when it is.                                                                                                                                  |
| `worker:<id>:tasks`  | list       | Every task that a worker reported.                                                                                                                                                                                                                            |
| `heartbeat:<id>`     | string     | Expires after the worker's `lease`, 30 seconds by default, unless a heartbeat renews it, every 10 seconds by default.                                                                                                                                         |
| `standby`            | sorted set | The workers that stand by for tasks that come back, scored by when each stops if it does not ask again, in server milliseconds.                                                                                                                               |

Lua scripts in [`src/stores/valkey.ts`](../../src/stores/valkey.ts) keep each step atomic. Taking a batch moves tasks from `retry` or `queue` to the worker's `inflight` list and records the time in `started`. Each request carries a new token, and the script stores the batch with it in `taken`. If the connection drops before the reply arrives, the client sends the same request again, and the script returns the stored batch instead of taking a second one. Without this, the first batch would stay in `inflight` and never run. The script sizes an auto batch from the length of `queue` and the sum of `processes`, which counts each worker that is not done as many times as it takes batches at once, and when `options` has an `overhead`, it stops an auto batch early and sizes a time batch from `estimated` and `estimates`. Reporting a batch removes each task from `inflight` and records it only if it was there, so a late report from a worker whose tasks were already handed to another worker is ignored. A failed task goes to `retry` while it has retries left, and is otherwise final. Reporting also appends the batch to `batches`, timed from `started`, or by the milliseconds that the worker says the batch ran, when it took the batch in one slot while it ran another, as workers do through [`tunnel: artifacts`](../tunnels/artifacts.md). Requeuing a lost worker's tasks restores `estimated` and clears its `started` and `taken`, in both slots, and its `processes`. Releasing a batch that a process took in a slot but did not run puts each of its tasks still in `inflight` back on `retry`, when `results` says it is being retried, or at the front of `queue`, restoring `estimated`, unless `stopped` is set, and clears the slot's `started` and `taken`.
