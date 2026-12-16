# Memory

`store: memory` keeps the queue in the memory of the coordinator's process. The coordinator runs no container and pulls no image, so it needs no Docker and runs on any runner, such as `macos-latest` or `windows-latest`.

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    store: memory
```

Workers need no input of their own: the coordinator publishes the kind of store with its address.

## When to Use It

Use it to run the coordinator without Docker, or to start it a few seconds sooner. It behaves as the [Valkey](valkey.md) store does, with the same batches, retries, bail and standby, which the same tests check for both.

With [`tunnel: artifacts`](../tunnels/artifacts.md), a run depends on nothing outside GitHub Actions: no tunnel service, no container and no image registry.

Use [Valkey](valkey.md) to inspect the queue while it runs, or when a slow step in the coordinator's process must not delay its workers, since Valkey answers them from a process of its own.

## How Workers Reach It

- **Through a tunnel**, [Pinggy](../tunnels/pinggy.md) or [bore](../tunnels/bore.md), the coordinator serves the queue on a local port behind the same gate and encryption as Valkey; see [Security](../security.md). Each call is a line of JSON, and so is its answer. [Local workers](../local-workers.md) reach it the same way.
- **Through the run's artifacts**, the coordinator runs the calls that workers upload against the queue in its process.

Either way, workers can call only what a worker needs: to register, take and report batches, and ask about the queue. They cannot fill the queue, read its summary or call anything else.

When a tunnel reconnects, a worker connects again and sends the calls that had no answer again. Each call carries an id, and the store answers a call that it has already run with the same answer, so no batch is taken twice.

## Limitations

- **Workers of the same version.** A worker of bored-ci 0.8.0 or before knows no memory store, and fails with the reason.
- **No image.** The input takes no tag and no image, so `memory:1` and `memory=<image>` are refused.
- **Nothing to inspect.** The queue has no keys to read while it runs. The summary and the results artifact hold what it knew when it finished.

## Local Runs

`bored-ci run --store memory` runs the tasks on local workers without Docker:

```console
$ npx bored-ci run --list 'find spec -name "*_spec.rb"' --run 'bundle exec rspec $BORED_CI_TASKS' --store memory
```
