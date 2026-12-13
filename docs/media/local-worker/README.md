# Recording the Local Worker Demo

`local-worker.tape` is a [vhs](https://github.com/charmbracelet/vhs) script that types the commands of the [local worker demo](../../local-workers.md#demo) in one terminal. The GIF is not committed: it is uploaded to GitHub and embedded in the documentation.

## Recording

You need `vhs` with `ttyd` and `ffmpeg`, a built CLI (`npm run build`), the `gh` CLI signed in, and an `ssh-ed25519` key of your GitHub login in `ssh-agent`. The run must be one that your login may help: the `Demo Local Worker` workflow allows `dblock`, so change `allow` for another login.

1. GitHub dispatches only workflows on the default branch. Push a scratch branch named `dblock/local-worker-demo-run` whose copy of `demo-local-worker.yml` also has `push:` with `branches: [dblock/local-worker-demo-run]`, and push an empty commit to it to start a run.
2. Run `docs/media/local-worker/record.sh` at once. The tape types the commands while the run is in progress and then prints the run's results with `bored-ci status`.
3. Delete the scratch branch.

## What Is Cut

The tape hides three waits: for the run's queue to be ready, for the laptop's workers to take tasks, and for the run to finish. The terminal goes on while it is hidden, so what the GIF shows is real output, with gaps. A typed comment says so. `laptop.cjs` shows the host name `laptop`, and `env.sh` keeps the cache directory out of the home directory, so that the recording shows neither.
