# Channel

The channel is how the coordinator and the workers of a run reach each other. GitHub Actions jobs accept no inbound connections, so the coordinator puts a service on its own runner behind a public tunnel, and the channel keeps everyone but the jobs of the run out of it. Valkey, the store of the queue, is the service that bored-ci puts there.

The channel lives in `src/channel` and holds no queue code. The coordinator and the workers use it only through two functions in `src/channel/index.ts`.

## Interface

- **`hostChannel`** puts a channel in front of a local port. It decides how workers prove themselves, saves the key when it needs one, makes the certificate, opens the gate and the tunnel, and publishes the endpoint. It fails at once when the run cannot be gated as `auth` asks, before the service starts.
- **`joinChannel`** takes the published endpoint and returns a local address that reaches the service, through a passage that answers the gate. It fails with the gate's reason when the gate refuses the job.

The endpoint is an artifact named `<id>-endpoint-<run attempt>` that holds the tunnel's host and port, how to get through (`oidc`, `key` or `none`), the certificate when the gate speaks TLS, and any strings that the host adds. The queue adds the kind of store. [Security](security.md) says what the gate protects.

A scope names what the channel puts on the wire and in the run's cache. It is `bored-ci` unless the host and the workers are given another, so that two products in one run cannot meet each other's keys.

## Compatibility

The coordinator and the workers of a run must use the same release of bored-ci. The `@v0` tag gives them that, unless a release lands in the middle of a run.

The gate's greeting, such as `bored-ci-gate 1`, carries the version of the handshake. The version changes when the handshake changes in a way that an older gate or passage cannot follow, such as another order of lines, another form of answer, or a new requirement for TLS. A worker that meets another version or scope fails at its first connection and says which it expected. Version 2 is the first with TLS and client certificates.

The endpoint artifact only grows. Readers ignore strings that they do not know. Removing a field or changing what one means is incompatible, and changes the version of the handshake too. A certificate in the endpoint means that the gate speaks TLS, so a worker that does not know the field fails at the handshake.

The TypeScript interface of `src/channel` is not published, so it has no promise of stability. It changes with bored-ci until it is published as an action or a package of its own.

## Lifetime

The channel lives as long as the process that hosts it. For bored-ci that is the coordinator, which runs for the whole job. In a test on GitHub's Linux, macOS and Windows runners, a server that one step started, detached with its output ignored, stayed up through the later steps, a delay of 20 seconds, and the post step of the same action. The runner stops what is left at the end of the job.

A channel has one service, and workers reach it only through the coordinator's tunnel, so workers cannot reach each other. Pinggy's free tunnels close after 60 minutes, and the channel ends with them.

## Hosting Beyond a Step

An action step ends with its process, so a channel that must outlive the step runs in a process of its own. `src/channel/host.ts` and `src/channel/join.ts` hold both sides, each in three functions that an action wraps: `startHost` and `startJoin` in the main step, `serveHost` and `serveJoin` in the detached process, and `finishHost` and `finishJoin` in the post step. The step and the process talk through a state file, a log and a stop file in the runner's temporary directory, which `src/channel/detached.ts` manages.

The host fails at once, and tells waiting workers why, when nothing listens on the service's port. A worker that is done uploads an artifact under `<name>-left-<attempt>-`, and the host waits for as many as it expects, up to a timeout, before it closes the channel. No action in this repository wraps them yet.
