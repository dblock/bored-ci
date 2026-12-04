import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { boreUrl, parseBoreAddress } from '../src/tunnels/bore.js';
import { parseTunnel, TUNNELS } from '../src/tunnels/index.js';
import { createIdentity, openPinggy, parsePinggyAddress, pinggyArgs } from '../src/tunnels/pinggy.js';
import { startTunnel, stripColors } from '../src/tunnels/process.js';

// Stands in for tunnel commands with scripts that print like them, so the tests need no network.
const dir = mkdtempSync(join(tmpdir(), 'bored-ci-tunnel-'));

function fake(name: string, script: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('parseTunnel', () => {
  it('uses the default server of a kind', () => {
    expect(parseTunnel(' pinggy ')).toEqual({ kind: TUNNELS.pinggy, server: 'a.pinggy.io' });
    expect(parseTunnel('bore')).toEqual({ kind: TUNNELS.bore, server: 'bore.pub' });
  });

  it('takes a server after the kind', () => {
    expect(parseTunnel('bore://bore.example.com')).toEqual({ kind: TUNNELS.bore, server: 'bore.example.com' });
    expect(parseTunnel('pinggy://eu.pinggy.io')).toEqual({ kind: TUNNELS.pinggy, server: 'eu.pinggy.io' });
  });

  it('rejects other kinds', () => {
    for (const value of ['ngrok', 'ngrok://example.com', '', 'toString']) {
      expect(() => parseTunnel(value)).toThrow(
        `Input tunnel must be a kind or kind://server, not "${value}"; the kinds are pinggy, bore.`,
      );
    }
  });

  it('rejects servers that are not host names', () => {
    for (const value of ['bore://', 'bore://host:7835', 'bore://host/path', 'bore://user@host', 'bore://a://b']) {
      expect(() => parseTunnel(value)).toThrow(
        `Input tunnel must be a kind or kind://server, not "${value}"; the server must be a host name.`,
      );
    }
  });

  it('says how long free Pinggy tunnels last', () => {
    expect(TUNNELS.pinggy!.expiresMinutes).toBe(60);
    expect(TUNNELS.bore!.expiresMinutes).toBeUndefined();
  });
});

describe('boreUrl', () => {
  it('builds release URLs for supported platforms', () => {
    expect(boreUrl('0.6.0', 'linux', 'x64')).toBe(
      'https://github.com/ekzhang/bore/releases/download/v0.6.0/bore-v0.6.0-x86_64-unknown-linux-musl.tar.gz',
    );
    expect(boreUrl('0.6.0', 'darwin', 'arm64')).toBe(
      'https://github.com/ekzhang/bore/releases/download/v0.6.0/bore-v0.6.0-aarch64-apple-darwin.tar.gz',
    );
  });

  it('rejects Windows', () => {
    expect(() => boreUrl('0.6.0', 'win32', 'x64')).toThrow(
      'bored-ci cannot run bore on win32 x64; use a Linux runner.',
    );
  });
});

describe('parseBoreAddress', () => {
  it('reads the address from colored bore output', () => {
    expect(
      parseBoreAddress(
        stripColors(
          '\x1b[2m2026-12-04T11:00:00Z\x1b[0m \x1b[32m INFO\x1b[0m bore_cli::client: listening at bore.pub:41234',
        ),
      ),
    ).toEqual({ host: 'bore.pub', port: 41234 });
  });

  it('ignores other lines', () => {
    expect(parseBoreAddress('INFO bore_cli::client: connected to server remote_port=41234')).toBeUndefined();
  });
});

describe('parsePinggyAddress', () => {
  it('reads the TCP address that Pinggy prints', () => {
    expect(parsePinggyAddress('tcp://gapjt-2600-4041.run.pinggy-free.link:45575')).toEqual({
      host: 'gapjt-2600-4041.run.pinggy-free.link',
      port: 45575,
    });
  });

  it('ignores the other lines that Pinggy prints', () => {
    for (const line of [
      'Allocated port 1 for remote forward to localhost:6379',
      'You are not authenticated.',
      'Your tunnel will expire in 60 minutes. Upgrade to Pinggy Pro to get unrestricted tunnels. https://dashboard.pinggy.io',
    ]) {
      expect(parsePinggyAddress(line)).toBeUndefined();
    }
  });
});

describe('pinggyArgs', () => {
  it('forwards a remote port to the local port without prompting', () => {
    const args = pinggyArgs(32768, 'a.pinggy.io', '/tmp/key');
    expect(args.slice(-3)).toEqual(['-R', '0:127.0.0.1:32768', 'tcp@a.pinggy.io']);
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('ExitOnForwardFailure=yes');
  });

  it('offers only the given key, ignoring the ssh config and agent', () => {
    const args = pinggyArgs(32768, 'a.pinggy.io', '/tmp/key');
    expect(args.slice(0, 2)).toEqual(['-F', '/dev/null']);
    expect(args[args.indexOf('-i') + 1]).toBe('/tmp/key');
    expect(args).toContain('IdentitiesOnly=yes');
    expect(args).toContain('IdentityAgent=none');
  });
});

describe('createIdentity', () => {
  it('makes an ed25519 key without a passphrase', async () => {
    const identity = await createIdentity();
    expect(readFileSync(identity, 'utf8')).toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(readFileSync(`${identity}.pub`, 'utf8')).toMatch(/^ssh-ed25519 \S+ bored-ci\n$/);
    rmSync(dirname(identity), { recursive: true, force: true });
  });
});

describe('openPinggy', () => {
  it('runs ssh with a new key and reads the address that Pinggy prints', async () => {
    // Stands in for ssh on the PATH: it fails unless given an existing key, then prints the server and forwarded port.
    const bin = mkdtempSync(join(dir, 'bin-'));
    writeFileSync(
      join(bin, 'ssh'),
      '#!/usr/bin/env bash\n' +
        'while [ $# -gt 0 ]; do case $1 in -i) key=$2; shift;; -R) forward=$2; shift;; tcp@*) host=${1#tcp@};; esac; shift; done\n' +
        'test -f "$key" || exit 3\necho "tcp://$host:${forward##*:}"\nexec sleep 30\n',
    );
    chmodSync(join(bin, 'ssh'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const tunnel = await openPinggy(32768, 'a.pinggy.io', 5_000);
      expect(tunnel).toMatchObject({ host: 'a.pinggy.io', port: 32768 });
      tunnel.stop();
    } finally {
      process.env.PATH = path;
    }
  });
});

describe('startTunnel', () => {
  it('resolves with the address that the command prints, among other lines, and stops it', async () => {
    const pinggy = fake(
      'pinggy',
      'echo "Allocated port 1 for remote forward to localhost:6379" >&2\n' +
        'echo "You are not authenticated."\necho "tcp://abc.run.pinggy-free.link:45575"\nexec sleep 30',
    );
    const tunnel = await startTunnel('ssh', pinggy, [], parsePinggyAddress, 5_000);
    expect(tunnel).toMatchObject({ host: 'abc.run.pinggy-free.link', port: 45575 });
    tunnel.stop();
  });

  it('strips colors before parsing', async () => {
    const bore = fake('colored', 'printf "\\033[32m INFO\\033[0m listening at bore.pub:41234\\n" >&2; exec sleep 30');
    const tunnel = await startTunnel('bore', bore, [], parseBoreAddress, 5_000);
    expect(tunnel).toMatchObject({ host: 'bore.pub', port: 41234 });
    tunnel.stop();
  });

  it('passes the arguments to the command', async () => {
    const bore = fake('arguments', 'echo "listening at $4:$2" >&2; exec sleep 30');
    const tunnel = await startTunnel(
      'bore',
      bore,
      ['local', '6380', '--to', 'bore.example.com'],
      parseBoreAddress,
      5_000,
    );
    expect(tunnel).toMatchObject({ host: 'bore.example.com', port: 6380 });
    tunnel.stop();
  });

  it('fails with the end of the output when the command exits', async () => {
    const bore = fake('exiting', 'echo "Error: could not connect to bore.pub:7835" >&2; exit 1');
    await expect(startTunnel('bore', bore, [], parseBoreAddress, 5_000)).rejects.toThrow(
      'bore exited with 1 before reporting a public address.\nError: could not connect to bore.pub:7835',
    );
  });

  it('fails when the command reports no address in time', async () => {
    const silent = fake('silent', 'exec sleep 30');
    await expect(startTunnel('ssh', silent, [], parsePinggyAddress, 200)).rejects.toThrow(
      'ssh did not report a public address within 0.2s.',
    );
  });

  it('fails when the command cannot start', async () => {
    await expect(startTunnel('bore', join(dir, 'missing'), [], parseBoreAddress, 5_000)).rejects.toThrow(
      'Could not start bore:',
    );
  });
});
