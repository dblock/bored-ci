# Security

The coordinator publishes the queue's address in a workflow artifact, which anyone who can see the run can download; on a public repository, that is anyone with a GitHub account. The tunnel accepts connections from anywhere, so the address alone would let anyone read and change the queue while the run lasts. To keep others out, the coordinator puts a gate in front of the queue that lets a connection through only when it comes from a job in the same run.

## Permissions

Give the coordinator and worker jobs the `id-token: write` permission, which lets them request OIDC tokens that GitHub signs. Setting any permission removes the ones you did not name, so also keep `contents: read` for `actions/checkout`:

```yaml
permissions:
  contents: read
  id-token: write
```

When the coordinator cannot request a token, it fails before it starts the queue, unless the run is for a pull request from a fork, which never gets the `id-token: write` permission; there, workers prove that they belong to the run with [a key in the Actions cache](#pull-requests-from-forks). The `auth` input sets how strict it is:

- `oidc`, the default, fails without a token, except in pull requests from forks, where it uses the key.
- `oidc:required` always fails without a token, in pull requests from forks too.
- `oidc:optional` never fails for want of a token: it uses the key, and warns outside pull requests from forks, where other runs may restore the key.
- `none` turns the gate off.

The coordinator publishes how workers get through the gate with the address, and a worker that cannot request a token when the gate asks for one fails with an error that names the permission.

## Pull Requests From Forks

Pull requests from forks get neither OIDC tokens nor secrets, so the coordinator makes a key for the run instead: 32 random bytes, which it saves in the [Actions cache](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching) for this attempt of the run before it publishes the queue's address. Workers restore the key and answer the gate's challenge with it, and the gate lets no other connection through.

This keeps the key from everyone outside the pull request:

- Only jobs can restore from the cache: GitHub has no way to download an entry from outside a run.
- GitHub saves what a pull request's run caches for that pull request alone, so the runs of the base branch and of other pull requests cannot restore it.
- The key never crosses the tunnel. Each answer is a hash of the challenge with the key, which works for that challenge alone.
- The key is worth nothing once the run is over, and its file is gone from the runner as soon as it is saved or restored.

So someone outside the run can no longer change the queue of a pull request from a fork, or report tasks as passed that never ran. The author of the pull request still can, as with any workflow: a pull request's jobs run the code and the workflow that it brings, so review what it changes before you trust its checks.

The key needs nothing in the workflow. The coordinator fails when the cache does not take the key, rather than leave the queue open; on a runner that has no Actions cache at all, as on some GitHub Enterprise Server instances, it warns and leaves the queue open.

Outside pull requests from forks, the cache keeps the key less well: every pull request can restore what a run of its base branch cached, so the key of a push to `main` is within reach of any pull request's jobs while that run lasts. That is why `oidc` fails there without a token, and why `oidc:optional`, which uses the key there, warns.

To run nothing in pull requests from forks without OIDC tokens, set `auth` to `oidc:required`, which makes the coordinator fail before it starts the queue:

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    auth: oidc:required
```

## Turning It Off

The handshake is on by default. Set the coordinator's `auth` input to `none` to leave the queue open, for example when the queue holds nothing that matters and you would rather not give jobs the `id-token: write` permission; the coordinator then gives no warning:

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    auth: none
```

Workers need no input of their own either way: they read from the endpoint artifact whether to do the handshake, and how.

## Handshake

For each connection, the gate sends a line with a new random challenge. The job answers with an OIDC token that GitHub issued to it for the audience `bored-ci:<challenge>`, and the gate checks that GitHub signed the token, with the keys it publishes for its issuer, that it has not expired, and that its audience, repository, run and attempt match the coordinator's own. When they do, the gate replies `ok` and carries the connection to Valkey unchanged; otherwise it replies with the reason and closes it, and the worker fails with that reason.

A token answers one challenge alone, so someone who sees one on its way through the tunnel cannot use it again. Jobs of other runs, of another attempt of this run, and of other repositories, including forks, get tokens that the gate refuses.

Where jobs prove themselves with the key, the answer is the `HMAC-SHA256` of the challenge with the key, in hexadecimal, and the gate accepts the one that it computes itself. The rest of the handshake is the same.

Workers connect to Valkey through a passage, a local port on their own runner that does the handshake for each connection and then carries it through. The coordinator checks its own tunnel the same way before it publishes the address.

## Limits

The gate decides who may connect but does not encrypt the connection. Whoever runs the tunnel server can read and change the queue's traffic, which holds task names, results and runner names, so do not put secrets in task names or rely on the queue for anything an attacker should not see. Any job in the run that has the `id-token: write` permission can pass the gate, and so can any job that can restore the key, including jobs that run code from the pull request, so do not run untrusted code in the run either.
