import { openBore } from './bore.js';
import { openPinggy } from './pinggy.js';
import type { Tunnel } from './process.js';

export type { Tunnel } from './process.js';

// A kind of tunnel: the server it uses unless the tunnel input names one, how long its tunnels last, and how to open
// one.
export interface TunnelKind {
  name: string;
  server: string;
  expiresMinutes?: number;
  open(localPort: number, server: string, timeoutMs: number): Promise<Tunnel>;
}

export const TUNNELS: Record<string, TunnelKind> = {
  pinggy: { name: 'pinggy', server: 'a.pinggy.io', expiresMinutes: 60, open: openPinggy },
  bore: { name: 'bore', server: 'bore.pub', open: openBore },
};

// The tunnel input: a kind, and the server to use.
export interface TunnelSpec {
  kind: TunnelKind;
  server: string;
}

// Reads the tunnel input, a kind such as `pinggy`, or a kind and a server such as `bore://bore.example.com`.
export function parseTunnel(value: string): TunnelSpec {
  const text = value.trim();
  const invalid = (reason: string) =>
    new Error(`Input tunnel must be a kind or kind://server, not "${value}"; ${reason}.`);
  const [name = '', server, ...rest] = text.split('://');
  const kind = Object.hasOwn(TUNNELS, name) ? TUNNELS[name] : undefined;
  if (!kind) throw invalid(`the kinds are ${Object.keys(TUNNELS).join(', ')}`);
  if (server === undefined) return { kind, server: kind.server };
  if (rest.length > 0 || !/^[A-Za-z0-9.-]+$/.test(server)) throw invalid('the server must be a host name');
  return { kind, server };
}
