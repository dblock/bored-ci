# Memory

`store: memory` keeps the queue in the memory of the coordinator's process. The coordinator runs no container and pulls no image, so it needs no Docker and runs on any runner, such as `macos-latest` or `windows-latest`.

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    store: memory
    tunnel: artifacts
```

Workers need no input of their own: the coordinator publishes the kind of store with its address.

## When to Use It

Use it with [`tunnel: artifacts`](../tunnels/artifacts.md) for a run that depends on nothing outside GitHub Actions: no tunnel service, no container and no image registry. It behaves as the [Valkey](valkey.md) store does, with the same batches, retries, bail and standby, which the same tests check for both.

Use [Valkey](valkey.md) with a tunnel for [local workers](../local-workers.md) and for the runs that the artifacts are too slow for, as [Artifacts](../tunnels/artifacts.md#when-to-use-it) describes.

## Limitations

- **Only through the run's artifacts.** No tunnel leads to the coordinator's process, so the coordinator fails at once with `tunnel: pinggy` or `tunnel: bore`, which is also the default. Set `tunnel: artifacts`.
- **No image.** The input takes no tag and no image, so `memory:1` and `memory=<image>` are refused.
- **Nothing to inspect.** The queue has no keys to read while it runs. The summary and the results artifact hold what it knew when it finished.

## Local Runs

`bored-ci run --store memory` runs the tasks on local workers without Docker:

```console
$ npx bored-ci run --list 'find spec -name "*_spec.rb"' --run 'bundle exec rspec $BORED_CI_TASKS' --store memory
```
