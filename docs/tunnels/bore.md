# Bore

`tunnel: bore` exposes the queue through [bore](https://github.com/ekzhang/bore), a TCP tunnel with a server you can run yourself.

## How It Works

The coordinator downloads bore 0.6.0 into the runner's tool cache, runs `bore local <port> --to <server>`, and reads the queue's public address from a line that bore logs, such as `listening at bore.pub:41234`. It runs on Linux and macOS runners, on x64 or arm64.

## Configuration

`tunnel: bore` uses the public `bore.pub` server, which is often down, so name a server you run instead:

```yaml
- uses: dblock/bored-ci/coordinator@v0
  with:
    list: find spec -name '*_spec.rb'
    tunnel: bore://bore.example.com
```

## Running a Server

Run `bore server` on a host that runners can reach, with bore's control port, 7835, open, along with the ports it hands out to tunnels, which `--min-port` and `--max-port` limit. bored-ci does not send a secret, so the server must not require one. bore tunnels do not expire, so they suit runs longer than the 60 minutes of free [Pinggy](pinggy.md) tunnels.
