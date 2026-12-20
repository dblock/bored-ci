# Artifacts

`tunnel: artifacts` lets workers reach the queue through the run's artifacts instead of a tunnel. There is no tunnel, gate, key or certificate, and the jobs need no `id-token: write` permission, in pull requests from forks too.

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    tunnel: artifacts
```

Workers need no input of their own: they read it from the endpoint artifact. The `auth` and `encrypt` inputs do nothing here, and `allow` is refused.

## When to Use It

Use it when you would rather not depend on a tunnel service, or when the run's tests take seconds or more per batch. Each call that waits for an answer takes a few seconds, against a fraction of a second through a tunnel, and workers hide most of it, so the cost is in the last batches, when they shrink to one task each. With `batch: 1`, every batch is one task, so a worker never takes one early and waits a round trip for each: use `auto` batches with this transport.

Use [Pinggy](pinggy.md) or [bore](bore.md) instead for many tasks that each take less than a second, for runs that last longer than about half an hour (see [Limitations](#limitations)), or for [local workers](../local-workers.md), since a laptop cannot upload the run's artifacts: `bored-ci work` fails for a run that uses them and says why.

## How It Works

The coordinator starts the store and fills the queue as it does with a tunnel. Then, instead of opening a tunnel, it publishes an endpoint artifact that says `"transport": "artifacts"`, and looks for calls every half second.

- **Calls.** A worker uploads its calls to the queue, such as taking a batch or reporting one, in artifacts named `<name>-calls-<run attempt>-c-<worker>-<n>`, numbered in order. Calls made together go in one artifact. Only that worker uploads under its name, since GitHub does not stop two jobs of a run from uploading artifacts with the same name. The coordinator deletes each once it has run it.
- **Replies.** The coordinator runs each worker's calls in order against the store, with the same scripts as with a tunnel, and uploads the answers of every worker that waits in one artifact, `<name>-calls-<run attempt>-r-<n>-<workers>`, named for the workers it answers, or `all` when they are too many to name. Each worker downloads only the replies that name it.
- **Who may call.** Only jobs of the run can upload its artifacts, so no gate is needed. The coordinator runs only the calls that workers make, on its own queues.

## Limitations

GitHub lists at most 1,000 artifacts of a run. In a run that had more, it listed those uploaded first, so the calls uploaded after them went unseen. The coordinator deletes each call once it has run it, four at a time, so the run keeps only the replies, which are fewer than 500, the calls that wait to be run, and the run's other artifacts. For a few seconds after an artifact is uploaded, GitHub may not find it by its name, so a deletion that finds nothing tries again, up to five times, two seconds apart. The coordinator warns once when the run has 800 artifacts, since past 1,000 it may miss the calls of workers, and says how many are its replies, calls of workers and the other jobs' artifacts: have the other jobs upload fewer, or use a tunnel. When the run has 1,000, the coordinator fails at once and says why, since it would otherwise take its workers for lost. When it stops, it waits at most 5 seconds for the last deletions.

GitHub lets a job upload at most 500 artifacts, so both ends spend them sparingly.

- **The coordinator** keeps 25 artifacts, and one more for each of its `queues`, for its endpoint, results and the like, and spends the rest, 475 without `queues`, on replies. Heartbeats and reports of batches get no reply unless they fail. It replies at most once a second, and the wait between replies doubles each time half of the replies left are spent: 2 seconds after about 4 minutes of workers that wait for answers all the time, 8 seconds after about 12, 32 seconds after about 20, up to 256 seconds, until it runs out after about 36 minutes. So this suits runs of up to about half an hour, and the coordinator warns when its `timeout` is longer than its replies last. Each reply says when the next comes, so that workers do not look for it sooner, and a worker's `finish` gets the next reply however recently the last went, so that the worker has its answer before the coordinator finishes. The coordinator keeps its last reply to say that it has run out: every worker that reads it fails with that reason, and the coordinator fails at once instead of waiting for its `timeout`. A worker that waits for an answer otherwise fails after 10 minutes.
- **A worker** uploads an artifact for each group of calls: for each batch of each process, with the next batch that it takes, and for each heartbeat, every 10 seconds unless its `heartbeat` input says otherwise, for as long as it runs, standing by included. So small batches, many `processes` and a short `heartbeat` all spend them faster: a worker with 4 processes and batches of one task that each take 10 seconds uploads about 30 artifacts a minute, and reaches 500 in about 17 minutes. Use `auto` or larger batches, fewer processes, or a longer `heartbeat`, and `lease` with it, for longer runs. A worker warns once it has uploaded 400 artifacts, and fails with that reason when it would upload a 501st.
- **Heartbeats** go in artifacts of their own, apart from a worker's other calls, and the coordinator runs them in no order. An upload to GitHub sometimes hangs for minutes, and it then holds back the calls behind it, but no heartbeat, so the worker is not taken for lost. A heartbeat that cannot be sent is said once in the worker's log. A worker's heartbeats all say the same, so the coordinator downloads the first and runs each that follows by its name.
- **Network failures** do not fail a worker at once. It tries its uploads, lists and downloads again for up to two minutes, after a name that does not resolve, a dropped connection, a timeout, or a 5xx or 429 status. Each try of an upload is a new copy of the call, named `<name>-<n>.1`, `.2` and so on, and the coordinator runs only one. Each copy counts toward the job's 500 uploads. Heartbeats are not tried again, since the next one follows. A coordinator of an older version does not know copies, so a worker does not try its uploads again with one. An outage longer than the worker's lease still loses the worker, so raise its `lease` to ride out the full two minutes. A request that GitHub refuses, with an answer that says why, fails the worker at once.
- **Lost workers** are found later than through a tunnel. A worker's heartbeat is a call, and its lease starts when the coordinator runs it. A heartbeat takes an upload and a poll to arrive, and a slow runner sends it late besides, so the lease lasts 20 seconds longer than the worker's `lease` input says, 50 seconds by default. So the coordinator takes a worker for lost only a moment after it ran every call that the run held, which is a third of the shortest lease of the workers, 10 seconds by default. While it is behind, say because GitHub answered slowly, it takes none for lost, and says in its log when a poll took 5 seconds or more.
- **Starting and stopping.** A worker starts in one call that waits for an answer: it reads the options of the queue, registers and takes the first batch of each process together. It asks for its queue and whether the queue is filled together too. With a batch that comes back empty, it hears whether the queue is drained. That saves a worker about three round trips before its first test and one after its last.
- **Standing by** costs three round trips each time a worker renews its mark, so a worker that stands by asks every 15 seconds instead of every 2, and the coordinator keeps its mark for three round trips longer than through a tunnel, more as its replies grow apart.

## Hiding the Round Trip

A worker does not wait for each call.

- **The next batch.** While a process runs a batch of more than one task, the worker already takes its next batch, which the store keeps in a second slot of that process. So each process holds two batches at once, and a slow worker can sit on its second batch while others have nothing to do, until batches shrink to one task. Batches shrink to one task as the queue empties, and then the worker takes no batch early, so that a task does not wait for a busy worker while another has nothing to do. A worker puts back a batch that it took early but did not run before it finished. Each reply also says which queues stopped after `bail` failures, and a worker that hears it before it starts a batch that it took early puts that batch back instead. A worker hears only the replies to its own calls, though, and while it runs a batch it waits for none, so after `bail` each process usually still runs the batch that it took early, where through a tunnel it would take no more.
- **Reports.** The worker reports a batch without waiting for the answer. A report that fails fails the worker's next call.
- **Starting late.** A worker skips the replies that were uploaded before its first call, since none of them can answer it, so one that starts late does not download them. Replies that pile up while a worker runs a batch, it downloads eight at a time.
- **The end.** While a worker waits for an answer, it checks every 15 seconds whether the coordinator finished. Once it has, the worker still looks for the answer for 20 seconds, since the coordinator answers the last calls as it stops.
- **Timings.** A batch taken early would be timed from when it was taken, so the worker says how long it ran, and the store times it by that. [Timings](../../DESIGN.md#timings) stay as accurate as with a tunnel.

## What Others Can See

On a public repository, anyone with a GitHub account can download a run's artifacts while they are kept, which is until the coordinator has run them for the calls, and a day for the replies. They hold task names, which tasks failed, and the jobs and runners of the workers, which the results artifact and the logs show too. They hold no secret. Do not put secrets in task names.
