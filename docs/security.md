# Security

The coordinator publishes the queue's address in a workflow artifact, which anyone who can see the run can download; on a public repository, that is anyone with a GitHub account. The tunnel accepts connections from anywhere, so the address alone would let anyone read and change the queue while the run lasts. To keep others out, the coordinator puts a gate in front of the queue that lets a connection through only when it comes from a job in the same run.

## Permissions

Give the coordinator and worker jobs the `id-token: write` permission, which lets them request OIDC tokens that GitHub signs. Setting any permission removes the ones you did not name, so also keep `contents: read` for `actions/checkout`:

```yaml
permissions:
  contents: read
  id-token: write
```

When the coordinator cannot request a token, it warns and leaves the queue open, as it does in pull requests from forks, which never get the `id-token: write` permission. It publishes whether the gate is on with the address, and a worker that cannot request a token when the gate is on fails with an error that names the permission.

## Turning It Off

The handshake is on by default. Set the coordinator's `auth` input to `none` to leave the queue open, for example when the queue holds nothing that matters and you would rather not give jobs the `id-token: write` permission; the coordinator then gives no warning:

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    auth: none
```

Workers need no input of their own either way: they read from the endpoint artifact whether to do the handshake.

## Handshake

For each connection, the gate sends a line with a new random challenge. The job answers with an OIDC token that GitHub issued to it for the audience `bored-ci:<challenge>`, and the gate checks that GitHub signed the token, with the keys it publishes for its issuer, that it has not expired, and that its audience, repository, run and attempt match the coordinator's own. When they do, the gate replies `ok` and carries the connection to Valkey unchanged; otherwise it replies with the reason and closes it, and the worker fails with that reason.

A token answers one challenge alone, so someone who sees one on its way through the tunnel cannot use it again. Jobs of other runs, of another attempt of this run, and of other repositories, including forks, get tokens that the gate refuses.

Workers connect to Valkey through a passage, a local port on their own runner that does the handshake for each connection and then carries it through. The coordinator checks its own tunnel the same way before it publishes the address.

## Limits

The gate decides who may connect but does not encrypt the connection. Whoever runs the tunnel server can read and change the queue's traffic, which holds task names, results and runner names, so do not put secrets in task names or rely on the queue for anything an attacker should not see. Any job in the run that has the `id-token: write` permission can pass the gate, including jobs that run code from the pull request, so do not run untrusted code in the run either.
