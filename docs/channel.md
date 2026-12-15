# Channel

The channel is how the coordinator and the workers of a run reach each other. GitHub Actions jobs accept no inbound connections, so the coordinator puts a service on its own runner behind a public tunnel, and the channel keeps everyone but the jobs of the run out of it.

The channel lives in the actions-tunnel library, which bored-ci installs from npm: <https://www.npmjs.com/package/actions-tunnel>. Its source is <https://github.com/dblock/actions-tunnel>. Its documentation describes the interface, the handshake and what stays the same between releases.

## How bored-ci Uses It

- The coordinator hosts the channel with `hostChannel`, in front of one service named `store`, the Valkey container that holds the queue. Workers join it with `joinChannel` and reach `store` through a local address.
- The scope is `bored-ci`. It names what the channel puts on the wire and in the run's cache: the first word of the gate's greeting, the audience of OIDC tokens, the key's cache entry, and the name in the certificate.
- The endpoint artifact is named `<id>-endpoint-<run attempt>`. It holds the tunnel's address, how to get through (`oidc`, `key` or `none`), the certificate when the gate speaks TLS, the names of the services, the logins that `allow` lists, and what bored-ci adds: the kind of store, so that workers connect to it without an input of their own, and the `sha`, `repository` and `ref` of the run, from `GITHUB_SHA`, `GITHUB_REPOSITORY` and `GITHUB_REF`, for workers outside the run that need the commit that the run tests.
- The `tunnel`, `auth` and `encrypt` inputs are the library's: see [Tunnels](tunnels/pinggy.md) and [Security](security.md). The exception is `tunnel: artifacts`, which the library does not provide and which uses no channel: see [Artifacts](tunnels/artifacts.md).

## Compatibility

The coordinator and the workers of a run must use the same release of bored-ci. The `@v0` tag gives them that, unless a release lands in the middle of a run. The gate's greeting, `bored-ci-gate 3`, carries the version of the handshake, and a worker that meets another version or scope fails at its first connection and says which it expected.
