# Security

Only the jobs of a run can use its queue, and the tunnel that carries it sees only encrypted bytes. Nobody outside the run can read the queue, change it, or report results to it. This holds for pushes, for pull requests, and for pull requests from forks, with the default settings.

bored-ci does not protect a run from itself, and it cannot stop the tunnel from cutting a run off:

- **A run's own jobs are trusted.** Every job of the run can use the queue, including jobs that run code from a pull request. The author of a pull request can change what its checks do, as in any workflow, so review a pull request before you trust its checks.
- **The tunnel can cut the connection.** Whoever runs the tunnel server can drop or delay traffic, so a run can fail or take longer. It sees that the run exists and how much traffic it carries, but not what the traffic holds, and it cannot change it.
- **A runner without the Actions cache has no gate in pull requests from forks.** The coordinator warns there, and the queue is open and not encrypted. See [Pull Requests From Forks](#pull-requests-from-forks).
- **`auth: none` turns off both the gate and the encryption,** and `encrypt: false` turns off the encryption alone.

The rest of this page says how that works and how to change it.

## Why the Queue Needs a Gate

The coordinator publishes the queue's address in a workflow artifact. On a public repository, anyone with a GitHub account can download it. The tunnel accepts connections from anywhere, so the address alone would let anyone use the queue while the run lasts.

So the coordinator puts a gate in front of the queue. The gate lets a connection through only when it proves that it comes from a job of the same run. Jobs prove that in one of two ways:

- **An OIDC token.** GitHub signs a token for the job that names its repository, run and attempt. This is the strongest proof, and bored-ci uses it wherever jobs can get a token.
- **A key in the Actions cache.** Pull requests from forks get no tokens. There, the coordinator makes a key for the run and saves it where only that pull request's jobs can read it.

## Encryption

The tunnel is a server that someone else runs, so the gate does not trust it. Unless `encrypt` is `false`, whenever a gate is on, the coordinator makes a certificate for the run and the gate speaks TLS 1.3 with it:

- **The certificate is the coordinator's alone.** The coordinator makes a key pair and a certificate that it signs itself, valid for two days. It keeps the private key on its runner, and never logs or publishes it.
- **Workers know it from the endpoint.** The coordinator publishes the certificate, which is not secret, in the endpoint artifact, and only the jobs of the run can write that artifact.
- **Workers trust that certificate and no other,** whatever the tunnel's host is called. If the gate shows another, the worker refuses the connection and says that someone may be in the middle of it.

So someone on the path cannot pose as the coordinator, and cannot read or change what passes. The challenge, the answer and the queue's traffic all go inside TLS. The last stretch, from a worker's passage to its own process on the same runner, is not encrypted.

## Permissions

Give the coordinator and worker jobs the `id-token: write` permission, so that they can request OIDC tokens. Setting any permission removes the ones you did not name, so keep `contents: read` for `actions/checkout`:

```yaml
permissions:
  contents: read
  id-token: write
```

Without the permission, the coordinator fails before it starts the queue, and says what is missing. Pull requests from forks never get the permission, and need nothing else: they use the key.

## The `auth` Input

The coordinator's `auth` input sets how jobs prove that they belong to the run. Workers need no input: they read how from the coordinator.

| `auth`              | Jobs Prove Themselves With                            | The Coordinator Fails When                                            |
| ------------------- | ----------------------------------------------------- | --------------------------------------------------------------------- |
| `auto`, the default | OIDC tokens, and the key in pull requests from forks. | Jobs outside a pull request from a fork lack `id-token: write`.       |
| `oidc`              | OIDC tokens alone.                                    | Jobs cannot get a token, which includes all pull requests from forks. |
| `key`               | The key alone, which needs no permission.             | The runner has no Actions cache.                                      |
| `none`              | Nothing. The queue is open, and not encrypted.        | Never.                                                                |

Use `oidc` to run nothing in pull requests from forks. Use `key` when you would rather not give jobs the `id-token: write` permission; read [The Key Elsewhere](#the-key-elsewhere) first. Use `none` only when the queue holds nothing that matters, and nobody on the tunnel's path could gain by reading or changing it:

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    auth: oidc
```

## Pull Requests From Forks

Pull requests from forks get neither OIDC tokens nor secrets. For them, the coordinator makes a key of 32 random bytes for this attempt of the run. It saves the key in the [Actions cache](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching) before it publishes the queue's address. Workers restore the key and answer the gate with it.

Nobody outside the pull request can get the key:

- Only jobs can restore from the cache. GitHub offers no way to download an entry from outside a run.
- GitHub keeps what a pull request's run caches for that pull request alone. Runs of the base branch and of other pull requests cannot restore it.
- The key never crosses the tunnel. Each answer is a hash of the gate's challenge with the key, and works for that challenge alone.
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
- **With the key,** the job answers with the `HMAC-SHA256` of the challenge with the key, in hexadecimal. The gate accepts the answer that it computes itself.

When the answer is right, the gate replies `ok` and carries the connection to Valkey unchanged. Otherwise it replies with the reason and closes the connection, and the worker fails with that reason.

An answer works for one challenge alone. Someone who sees one on its way through the tunnel cannot use it again.

Workers connect to Valkey through a passage: a local port on their own runner that answers the gate for each connection and then carries it through. The coordinator checks its own tunnel the same way before it publishes the address.
