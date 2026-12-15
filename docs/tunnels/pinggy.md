# Pinggy

The default tunnel, `tunnel: pinggy`, exposes the queue through [Pinggy](https://pinggy.io)'s free TCP tunnels. It needs no account and nothing but the runner's `ssh`.

## How It Works

The coordinator makes a new key for the tunnel with `ssh-keygen`, since Pinggy's free tunnels accept any key, and runs `ssh -p 443 -R0:127.0.0.1:<port> tcp@a.pinggy.io`. It offers only that key, never the runner's own keys or `ssh` agent. It reads the queue's public address from a line that Pinggy prints, such as `tcp://abc.run.pinggy-free.link:41234`.

## Limitations

Free Pinggy tunnels close after 60 minutes, and workers lose the queue when they do, so the coordinator warns when `timeout` is 3600 or more. For longer runs, use [bore](bore.md) with a server you run.

## Configuration

`tunnel: pinggy://<server>` connects to another Pinggy server than `a.pinggy.io`.
