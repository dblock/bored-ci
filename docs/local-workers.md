# Local Workers

`bored-ci work` makes your machine one more worker of a run that is in progress. It takes batches from the run's queue, runs them at the run's commit, and reports the results like any worker. It is an [optional worker](workers.md#optional-workers): the run never waits for it, so a laptop that closes its lid costs nothing.

## Demo

The `Demo Local Worker` workflow runs [`demo/local-worker`](../demo/local-worker): twelve Vitest files that take 2, 8 and 20 seconds, 120 seconds in all, on one hosted worker. It runs for pull requests that change `demo/local-worker`, and on demand. Run `bored-ci work` while it is in progress, and your machine takes a share of the files.

![In one terminal the laptop waits for a run; in another a change is pushed and opened as a pull request; the laptop connects to the run, takes tasks and passes them, and the report lists it next to the hosted worker.](https://github.com/user-attachments/assets/528574ef-69fa-4c4c-8898-e69aa833f649)

In the recording, the laptop runs `bored-ci work dblock/bored-ci` with no options and waits. In a second terminal, a change to a test is pushed and opened as a pull request. The run starts, the laptop connects to its queue and runs its share, and `bored-ci status` lists it next to the hosted worker. The recording cuts the waits, as [its README](media/local-worker/README.md) says, and shows the host name `laptop`.

| Laptop         | Runs | Run time       | Files run by the laptop |
| -------------- | ---- | -------------- | ----------------------- |
| none           | 2    | 2m42s to 2m52s | 0 of 12                 |
| 1 or 2 workers | 7    | 1m24s to 1m59s | 5 to 9 of 12            |

These are samples from one machine on one day. About 28 seconds of each run go to building the actions before the queue is ready. The laptop's share depends on when it joins.

## Setting up the Run

Put your login in the coordinator's `allow`. Keep `standby`, so that a batch from a laptop that disappears is picked up again. `allow` needs TLS, so `auth` cannot be `none`:

```yaml
jobs:
  coordinator:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v7
      - uses: dblock/bored-ci/coordinator@v0
        with:
          list: files
          workers: 3
          standby: 1
          allow: dblock
```

The workers need nothing more. Only the logins in `allow` can use the queue from outside the run. See [Security](security.md#people-outside-the-run).

## Running It

You need:

- Node 24 or later and git.
- An `ssh-ed25519` or `ssh-rsa` key that is on your GitHub account, at `https://github.com/<login>.keys`.
- A token that can read the repository's Actions artifacts, from `GITHUB_TOKEN`, `GH_TOKEN` or `gh auth login`. It goes to GitHub's API only, never to the tunnel.

```console
$ npx bored-ci work owner/repo
Looking for runs of pull_request events by dblock, not on the default branch.
Waiting for a run of owner/repo to start.
Helping run 42 of owner/repo, attempt 1, as dblock.
Running the tasks of run 42 on this machine:
  repository: owner/repo
  commit: 0123456789abcdef0123456789abcdef01234567
  command: bundle exec rspec
  root: /home/you/.cache/bored-ci/work
  directory: /home/you/.cache/bored-ci/work/owner-repo/42/worker-1/checkout
  run: https://github.com/owner/repo/actions/runs/42
```

It checks every 15 seconds and prints a line only when something changes. When a run's queue is empty, it waits for the next run, or exits with `--once`. Ctrl-C stops it. The batch in progress is stopped and not reported, so it goes back to the queue when its lease ends.

| Option                     | Default                             | Description                                                                                                                                        |
| -------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--run <id>`               | the latest that qualifies           | The run to help. The options below do not filter a run that you name, except that a fork is always refused.                                        |
| `--branch <name>`          |                                     | Only look at the runs of this branch.                                                                                                              |
| `--name <name>`            | `bored-ci`                          | The coordinator's `id` input, or else its `name`.                                                                                                  |
| `--login <login>`          | the login of the token              | The GitHub login to prove, which the run's `allow` must list.                                                                                      |
| `--key <file or name>`     | the first key of `ssh-agent`        | The key to sign with: a key file, public or private, or the name or fingerprint of a key in `ssh-agent`. An `ssh-rsa` key needs 2048 bits or more. |
| `--command <command>`      | the workflow's `run` at that commit | The command that runs a batch. It wins over the workflow's.                                                                                        |
| `--env <NAME=value>`       |                                     | A variable for the command; repeat it. See [Security](#security).                                                                                  |
| `--workers <n\|auto>`      | `1`                                 | How many workers to run on this machine, up to 64. See [Several Workers](#several-workers).                                                        |
| `--root <dir>`             | `~/.cache/bored-ci/work`            | Where the command keeps its directories. See [Setup](#setup).                                                                                      |
| `--keep`                   |                                     | Keep the directories of a run after it, instead of removing them.                                                                                  |
| `--checkout <command>`     | the built-in fetch                  | How the commit gets into `{dir}`, or `none` to use the existing `--dir`.                                                                           |
| `--dir <path>`             |                                     | With `--checkout none`, the existing directory to run in; it may contain `{index}`.                                                                |
| `--before <command>`       |                                     | Run once before any worker checks out.                                                                                                             |
| `--setup <command>`        |                                     | Run for each worker in its directory, before its first batch.                                                                                      |
| `--teardown <command>`     |                                     | Run for each worker when it ends, whatever the reason, before its directory is removed.                                                            |
| `--port <name>`            |                                     | Reserve a free TCP port for each worker; repeat it for more.                                                                                       |
| `--timeout <n>`            | `300`                               | The seconds that each `--before`, `--setup` and `--teardown` command may take.                                                                     |
| `--lease <seconds>`        | `30`                                | How long the coordinator waits for a sign of life before it puts your batch back.                                                                  |
| `--heartbeat <seconds>`    | `10`                                | How often to sign that your machine is alive. It must be shorter than the lease.                                                                   |
| `--os <os>`                | this machine's                      | The operating system to present: `linux`, `macos`, `windows` or `any`. See [Operating System](#operating-system).                                  |
| `--author <login>`         |                                     | Also help the pull requests of this login; repeat it. See [Which Runs](#which-runs).                                                               |
| `--any-author`             |                                     | Help the pull requests of any author of the repository.                                                                                            |
| `--include-default-branch` |                                     | Also help runs on the default branch, and runs of `push` and `workflow_dispatch`.                                                                  |
| `--event <name>`           |                                     | Also help runs of this event, such as `schedule`; repeat it.                                                                                       |
| `--once`                   |                                     | Help one run, then exit.                                                                                                                           |

The command is the `run` input of the worker in the workflows at the run's commit, found by the coordinator's `--name`. A worker that sets `serve` needs `--command`. A [custom runner](runners/custom.md) is read from that commit too. The command runs in the checkout, as `bored-ci run` does, with the batch's tasks as arguments and in `BORED_CI_TASKS`.

## Setup

A fresh checkout has no dependencies and no services. These options prepare the machine with commands of your own. They run with the same [minimal environment](#security) as the batches.

Everything lives under the root: `~/.cache/bored-ci/work`, or `$XDG_CACHE_HOME/bored-ci/work` when that is set, or the local application data folder on Windows. `--root` changes it.

```text
<root>/<owner>-<repo>/<run id>/worker-<n>/checkout
<root>/<owner>-<repo>/<run id>/worker-<n>/home
```

Each directory that the command makes has a `.bored-ci-work` file, and the command deletes only directories that have it. It refuses a root that is `/`, your home directory or the current directory. The directories of a run go when the run ends or a worker leaves. `--keep` keeps them, and a kept run is replaced when the same run is helped again.

For a run, `--before` runs once. Then each worker does its checkout, `--setup`, its batches and `--teardown`, and its directory is removed.

- `--before <command>` runs once, before any worker checks out, such as to start a database container. If it fails, the run is not helped, and its output is printed.
- `--checkout <command>` replaces the built-in fetch. It must leave the run's commit checked out in `{dir}`. `--checkout none` skips it, and `--dir <path>` then names the directory to run in. After either, the directory's `HEAD` must be the run's commit, or the command refuses.
- `--setup <command>` runs for each worker in its directory after the checkout, such as `npm ci`. If it fails, only that worker stops, with its output. It never takes a batch.
- `--teardown <command>` runs for each worker when it is done, has failed or was interrupted, also after a failed setup and on Ctrl-C. A failing teardown prints a warning and does not change the exit code.
- `--timeout <seconds>` limits each of `--before`, `--setup` and `--teardown`, 300 by default. A command that takes longer is stopped with the processes that it started, and counts as failed.
- `--port <name>` reserves a free TCP port for each worker, as `BORED_CI_PORT_<NAME>` (upper case, `-` as `_`) and as `{port.<name>}`. The port is released right before the checkout, so another process can take it. Start your service first, and run again if that happens.

Placeholders work in `--checkout`, `--before`, `--setup`, `--teardown` and `--dir`. They are replaced once. Paths are quoted for the shell. A name after a dollar sign, such as `${HOME}`, is left to the shell, and an unknown name is an error.

| Placeholder     | Value                                   |
| --------------- | --------------------------------------- |
| `{dir}`         | The worker's checkout directory.        |
| `{sha}`         | The run's commit.                       |
| `{repository}`  | `owner/repo`.                           |
| `{index}`       | The worker's number, from 1.            |
| `{root}`        | The root.                               |
| `{home}`        | The worker's throwaway home directory.  |
| `{port.<name>}` | The port that `--port <name>` reserved. |

`--before` has only `{sha}`, `{repository}` and `{root}`, since it belongs to no worker. Every command prints its output with the worker's prefix, and all of them are listed before the first batch.

A laptop that helps a repository whose workflow is like the [Playwright demo](https://github.com/dblock/bored-ci/tree/main/demo/playwright), with two workers:

```console
$ npx bored-ci work owner/repo --workers 2 \
    --setup 'cd demo/playwright && npm ci && npx playwright install chromium'
```

The batch command is the `run` input of that workflow's worker, `cd demo/playwright && npx playwright test`, so the example needs no `--command`. `--setup` runs at the root of the checkout, so it changes into `demo/playwright` itself. The browsers go to the worker's empty home and download again for every run. Point `PLAYWRIGHT_BROWSERS_PATH` somewhere stable with `--env` to keep them.

None of these options sandbox anything. `--before`, `--checkout`, `--setup`, `--teardown` and the batches run as you, with your files and network. The marker only protects directories from this command's own deletes. `--port` holds a port only briefly, and `--timeout` does not limit the batches.

## Which Runs

By default, the local worker helps only runs that you made, in pull requests, that are not on the default branch. A run qualifies when all of these hold:

- Its event is `pull_request`.
- The author of the pull request and the user who started the run are your login, from `--login`, else the token.
- Its head branch is not the repository's default branch, which it reads from GitHub.

It skips every other run without a word, except that the waiting line counts them: `Skipped 3 run(s) that the filter does not select.` It prints the effective filter when it starts. The options widen it:

- `--author <login>` adds a login whose pull requests and runs also qualify. Repeat it for more.
- `--any-author` accepts any author in the repository.
- `--include-default-branch` accepts the default branch, and adds the events `push` and `workflow_dispatch`, which start runs on it.
- `--event <name>` adds an event. Events other than `pull_request` have no pull request author, so the user who started the run must be an author that the filter allows.

A run must also have the endpoint of the coordinator that `--name` names, and its `allow` must list your login. A run whose coordinator has [`tunnel: artifacts`](tunnels/artifacts.md) can never be helped, since nothing outside the run can upload its artifacts, so the command fails for it and says to use a tunnel such as `tunnel: pinggy`.

Forks are always refused, whatever the options say. That means a run whose commit comes from another repository than the one you asked for, a run that GitHub says is of a fork, and a run whose coordinator publishes another repository. A coordinator that publishes no commit is refused too.

## Operating System

The local worker registers with the operating system of the machine, from `process.platform`, or the one that `--os` gives. The summary and `bored-ci status` show it next to the job, as in `work (macOS)`, and `--os any` shows `work (any OS)`.

Today this is for reporting only. The queue cannot give a batch an operating system, so the local worker takes the next batch whatever it is. Choosing batches by operating system would need the list command to tag tasks, the queue to keep the tags and `TAKE` to skip the ones that do not match. This version does not do that.

## Several Workers

`--workers <n>` makes the machine several optional workers of the same run, which suits a machine with cores to spare. `--workers auto` takes half the cores, at least 1 and at most 8. Without the flag there is one worker.

This is not the coordinator's `workers` input. That counts the jobs that the run depends on, and these workers are optional, so they never count toward it.

- The local worker finds the run, checks the filter and joins the tunnel once, and runs the workers in one process.
- Each worker has its own checkout, home directory, connection, registration, heartbeat and batches. Each removes its directory when it ends, and all of them are gone after Ctrl-C.
- The summary shows them as `work #1 (macOS)`, `work #2 (macOS)` and so on. Output lines start with `[work #2]`, and each worker prints how many batches and tasks it ran when it ends.
- A worker that fails ends alone with one line, and the others go on. Its lease ends and the queue puts its batch back. When every worker fails, the command exits with the last error.
- Ctrl-C stops all of them. Batches that are running are stopped and not reported, and go back to the queue when their leases end.

Each worker's command gets these, besides the [minimal environment](#security):

| Variable                | Value                                                                         |
| ----------------------- | ----------------------------------------------------------------------------- |
| `BORED_CI_WORKER_INDEX` | The worker's number, from 1 to the number of workers.                         |
| `TEST_ENV_NUMBER`       | The same number as a string, such as `1` for the first. `--env` overrides it. |
| `HOME` and `TMPDIR`     | An empty directory of its own, removed at the end.                            |
| `BORED_CI_PORT_<NAME>`  | A port that `--port <name>` reserved for this worker.                         |

`TEST_ENV_NUMBER` is `1` for the first worker, where [parallel_tests](https://github.com/grosser/parallel_tests) leaves it empty, so that every worker is told apart. The two worker variables are set only when there are several workers.

A value of `--env` may contain `{index}`, which each worker replaces with its number, so that the workers do not share a database or a port:

```console
$ npx bored-ci work owner/repo --workers 3 --env DATABASE=app_test_{index}
```

The first worker gets `app_test_1`, the second `app_test_2`. A test command that already uses several cores needs few workers, since they compete for the same cores. Keep `standby` set. A laptop that sleeps leaves several batches in flight, and a worker that the run depends on must be there to take them back.

## Why It Does Not Stall a Run

- The coordinator does not count it among the workers that it waits for, so the run ends when the workers that it depends on are done, whether or not the local worker is.
- It never stands by. When the queue is empty, it stops.
- Its batch goes back to the queue when its lease ends, as for any lost worker, and the other workers run it. `--lease` sets how long that takes, 30 seconds by default. Keep `standby` set, so that a worker is still there when a batch comes back. See [Optional Workers](workers.md#optional-workers).
- The run does not stop early when the local worker is the only worker so far.

## Security

The local worker runs the code of a commit on your machine. It is not a sandbox. The tests of that commit can read your files, use your network and do whatever your account may do. What the local worker does to limit that:

- It refuses forks, and any run of another repository than the one you asked for. What it runs is code that someone with write access pushed. You still have to trust that person: a pull request of a colleague is as safe as that colleague's laptop.
- It runs without asking, so the filter is what stands between a run and your machine. By default it takes only the pull requests that you opened, never the default branch, and only from a coordinator whose `allow` lists your login. It prints the repository, commit, command and run before it starts. `--author`, `--any-author`, `--include-default-branch` and `--event` widen the filter on purpose.
- It runs the command with a small environment: `PATH`, `LANG`, `LC_ALL` and `TERM` if you have them, `CI=true`, and `HOME` and `TMPDIR` set to an empty directory that it removes afterwards (unless `--keep`), plus what `--env` gives. Your own environment does not pass, so your tokens, cloud credentials and `SSH_AUTH_SOCK` do not reach the command by the usual variables. Tools that keep caches in `HOME` start cold, so point them elsewhere with `--env`. Code that reads files by absolute path, such as `~/.ssh` through the user database, still can.
- With the built-in fetch, the checkout has exactly one commit, in a directory of its own under the root, and the command runs in it. Nothing stops the command from leaving it.
- Your GitHub token goes to GitHub's API only. The gate sees a signature of your ssh key, for one connection to one gate.

Run `bored-ci work` in a container or a virtual machine when you need more than that, such as one that has the Docker socket and nothing of your home directory. Do not set `allow` in workflows that run pull requests from forks.

## Limitations

- It helps only the queue of workers that name no `queue`. A queue that workers name has no local worker yet.
- Each worker runs one batch at a time, with one process, and the reproduction commands in the summary are those of its command.
- Submodules and Git LFS files are not fetched.
- Tasks that finally fail on it fail the coordinator, since no worker job reports them.
- The tunnel closes when the run's does, and the local worker then stops with an error that says so.
- It needs bash, so it runs on Linux and macOS, and on Windows with a bash on the path.
- It must speak the protocol of the run's coordinator, and fails with the reason when it does not. Install the version of bored-ci that the workflow uses, for example `npx bored-ci@0.9.0 work owner/repo`.
