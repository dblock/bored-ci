# Security

With the default settings, only the jobs of a run can use its queue, and the tunnel that carries it sees only encrypted bytes. Nobody outside the run can read the queue, change it, or report results to it. This holds for pushes, for pull requests, and for pull requests from forks.

bored-ci does not protect a run from itself, and it cannot stop the tunnel from cutting a run off:

- **A run's own jobs are trusted.** Every job of the run can use the queue, including jobs that run code from a pull request. The author of a pull request can change what its checks do, as in any workflow, so review a pull request before you trust its checks.
- **The tunnel can cut the connection.** Whoever runs the tunnel server can drop or delay traffic, so a run can fail or take longer. It sees that the run exists and how much traffic it carries, but not what the traffic holds, and it cannot change it.
- **A runner without the Actions cache has no gate in pull requests from forks.** The coordinator warns there, and the queue is open and not encrypted. See [Pull Requests From Forks](#pull-requests-from-forks).
- **`auth: none` turns off both the gate and the encryption,** and `encrypt: false` turns off the encryption alone, which `auth: key` does not allow.
- **The logins in `allow` can use the queue from outside the run.** It is empty by default. See [People Outside the Run](#people-outside-the-run).
- **`tunnel: artifacts` has no tunnel, gate or encryption.** Only jobs of the run can upload its artifacts, which carry the queue's calls, but on a public repository anyone with a GitHub account can read them. See [Artifacts](tunnels/artifacts.md#what-others-can-see).

The rest of this page says how the gate and the encryption work and how to change them. None of it applies to [`tunnel: artifacts`](tunnels/artifacts.md).

## Why the Queue Needs a Gate

The coordinator publishes the queue's address in a workflow artifact. On a public repository, anyone with a GitHub account can download it. The tunnel accepts connections from anywhere, so the address alone would let anyone use the queue while the run lasts.

So the coordinator puts a gate in front of the queue. The gate lets a connection through only when it proves that it comes from a job of the same run. Jobs prove that in one of two ways:

- **An OIDC token.** GitHub signs a token for the job that names its repository, run and attempt. This is the strongest proof, and bored-ci uses it wherever jobs can get a token.
- **A key in the Actions cache.** Pull requests from forks get no tokens. There, the coordinator makes a client certificate and a private key for the run and saves them where only that pull request's jobs can read them.

## Encryption

The tunnel is a server that someone else runs, so the gate does not trust it. Unless `encrypt` is `false`, whenever a gate is on, the coordinator makes a certificate for the run and the gate speaks TLS 1.3 with it:

- **The certificate is the coordinator's alone.** The coordinator makes a key pair and a certificate that it signs itself, valid for two days. It keeps the private key on its runner, and never logs or publishes it.
- **Workers know it from the endpoint.** The coordinator publishes the certificate, which is not secret, in the endpoint artifact, and only the jobs of the run can write that artifact.
- **Workers trust that certificate and no other,** whatever the tunnel's host is called. If the gate shows another, the worker refuses the connection and says that someone may be in the middle of it.
- **With `auth: key`, the gate asks for a certificate too.** It lets through only the client certificate that the coordinator saved in the cache, in the TLS handshake, so that a client that does not have it is refused before it can send a line. That takes TLS, so the coordinator fails with `encrypt: false` and `auth: key`.

So someone on the path cannot pose as the coordinator, and cannot read or change what passes. The challenge, the answer and the queue's traffic all go inside TLS. The last stretch, from a worker's passage to its own process on the same runner, is not encrypted.

## Permissions

Give the coordinator and worker jobs the `id-token: write` permission, so that they can request OIDC tokens. Setting any permission removes the ones you did not name, so keep `contents: read` for `actions/checkout`:

```yaml
permissions:
  contents: read
  id-token: write
```

Without the permission, the coordinator fails before it starts the queue, and says what is missing. Pull requests from forks never get the permission, and need nothing else: they use the key.

## People Outside the Run

The coordinator's `allow` input lists GitHub logins that may also use the queue from outside the run, such as [`bored-ci work`](local-workers.md) on a laptop. Such a laptop has no OIDC token and no key in the Actions cache, so it proves itself with a signature instead. The gate sends a challenge, and the laptop signs it with `ssh-keygen` and an `ssh-ed25519` or `ssh-rsa` key that GitHub lists for the login, over the service and the gate's certificate. The gate fetches the keys that GitHub lists for the login and checks the signature. The private key never leaves the laptop, and the signature works for one connection to one gate. The actions-tunnel library does this, and its [security documentation](https://github.com/dblock/actions-tunnel/blob/main/docs/security.md) has the details.

How `allow` combines with `auth`:

- `allow` adds to `auth`: the jobs of the run prove themselves the way `auth` says, and the allowed logins sign.
- `allow` needs the gate and TLS, so the coordinator fails when `auth` is `none` or `encrypt` is `false` and `allow` lists a login, rather than send a signature's traffic in the clear.
- With `auth: oidc` or `auth: key`, nothing else changes for jobs. `allow` does not let in anyone who is not listed, and a listed login still has to hold a key on GitHub.
- A login in `allow` can use the queue: read it, take batches and report results. List only people who may run the code of the run on their machines, and read [Local Worker Security](local-workers.md#security).
- Do not set `allow` in workflows that run pull requests from forks.

## The `auth` Input

The coordinator's `auth` input sets how jobs prove that they belong to the run. Workers need no input: they read how from the coordinator.

| `auth`              | Jobs Prove Themselves With                            | The Coordinator Fails When                                            |
| ------------------- | ----------------------------------------------------- | --------------------------------------------------------------------- |
| `auto`, the default | OIDC tokens, and the key in pull requests from forks. | Jobs outside a pull request from a fork lack `id-token: write`.       |
| `oidc`              | OIDC tokens alone.                                    | Jobs cannot get a token, which includes all pull requests from forks. |
| `key`               | The key alone, which needs no permission, and TLS.    | The runner has no Actions cache, or `encrypt` is `false`.             |
| `none`              | Nothing. The queue is open, and not encrypted.        | Never.                                                                |

Use `oidc` to run nothing in pull requests from forks. Use `key` when you would rather not give jobs the `id-token: write` permission; read [The Key Elsewhere](#the-key-elsewhere) first. Use `none` only when the queue holds nothing that matters, and nobody on the tunnel's path could gain by reading or changing it:

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    auth: oidc
```

## Pull Requests From Forks

Pull requests from forks get neither OIDC tokens nor secrets. For them, the coordinator makes a client certificate and its private key for this attempt of the run. It saves them in the [Actions cache](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching) before it publishes the queue's address. Workers restore them and show the certificate to the gate in the TLS handshake.

Nobody outside the pull request can get the key:

- Only jobs can restore from the cache. GitHub offers no way to download an entry from outside a run.
- GitHub keeps what a pull request's run caches for that pull request alone. Runs of the base branch and of other pull requests cannot restore it.
- The private key never crosses the tunnel. The gate lets through only that certificate, and TLS makes each client prove that it holds the key for this connection alone.
- The key's file is removed from the runner as soon as it is saved or restored, and the key is worth nothing once the run is over.

The coordinator fails when the cache does not take the key. It does not fall back to an open queue.

### Without a Cache

Some runners have no Actions cache, as on some GitHub Enterprise Server instances. In a pull request from a fork, `auto` then has no way to gate the queue. It warns and leaves the queue open. Set `auth` to `oidc` to fail there instead.

## The Key Elsewhere

With `auth: key`, every run uses the key, and jobs need no `id-token: write` permission.

The cache keeps the key less well outside pull requests from forks. Every pull request can restore what a run of its base branch cached. So while a push to `main` runs, the jobs of any open pull request could restore its key. That takes a pull request whose workflow goes looking for the key, during that run.

This is why `auto` does not use the key there, and fails without a token instead.

## How the Gate Works

The gate speaks [TLS](#encryption) first. Then, for each connection, it sends a line with a new random challenge, and reads one line in answer.

- **With OIDC tokens,** the job answers with a token that GitHub issued to it for the audience `bored-ci:<challenge>`. The gate checks that GitHub signed the token and that it has not expired. It also checks that the audience, repository, run and attempt match the coordinator's own. Jobs of other runs, of another attempt of this run, and of other repositories get tokens that the gate refuses.
- **With the key,** the gate has already checked the job's client certificate in the TLS handshake, so the job only answers `certificate`.
- **With `auth: none`,** there is nothing to check, and the job answers `none`.

The line that the job answers with is the name of the service that it wants, which is `store` for the queue, a space, and the answer, such as `store <answer>`. The handshake is at version 3, which the gate's greeting `bored-ci-gate 3` says. When the answer is right, the gate replies `ok` and carries the connection to Valkey unchanged. Otherwise it replies with the reason and closes the connection, and the worker fails with that reason. The gate and its handshake live in the actions-tunnel library, whose [security documentation](https://github.com/dblock/actions-tunnel/blob/main/docs/security.md) has the details.

A token works for one challenge alone, and the tunnel only carries it inside TLS, so someone on its path cannot see it to use it again.

Workers connect to the store, Valkey or the [memory](stores/memory.md) store that the coordinator serves, through a passage: a local port on their own runner that answers the gate for each connection and then carries it through. The coordinator checks its own tunnel the same way before it publishes the address.
