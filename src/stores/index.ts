import type { Endpoint } from '../client.js';
import type { Queue } from '../queue.js';
import { connectValkey } from './valkey.js';

// A kind of store: the image and tag the coordinator runs, the port that image listens on, and how to connect to the
// queue in it, waiting until it answers.
export interface StoreKind {
  name: string;
  image: string;
  tag: string;
  port: number;
  connect(endpoint: Endpoint, name: string, timeoutMs: number): Promise<Queue>;
}

export const STORES: Record<string, StoreKind> = {
  valkey: { name: 'valkey', image: 'valkey/valkey', tag: '9.2-alpine', port: 6379, connect: connectValkey },
};

// Finds a kind of store by name, such as the one in the endpoint that the coordinator publishes.
export function findStore(name: string): StoreKind {
  const kind = Object.hasOwn(STORES, name) ? STORES[name] : undefined;
  if (!kind)
    throw new Error(`bored-ci has no store named "${name}"; the stores are ${Object.keys(STORES).join(', ')}.`);
  return kind;
}

// The store input: a kind, and the image to run for it.
export interface StoreSpec {
  kind: StoreKind;
  image: string;
}

// Reads the store input, a kind such as `valkey`, or a kind and a tag of its image such as `valkey:8.1`.
export function parseStore(value: string): StoreSpec {
  const invalid = (reason: string) => new Error(`Input store must be a kind or kind:tag, not "${value}"; ${reason}.`);
  const [name = '', tag, ...rest] = value.trim().split(':');
  const kind = Object.hasOwn(STORES, name) ? STORES[name] : undefined;
  if (!kind) throw invalid(`the kinds are ${Object.keys(STORES).join(', ')}`);
  // Docker tags are up to 128 letters, digits, underscores, periods and dashes, not starting with a period or dash.
  if (tag !== undefined && (rest.length > 0 || !/^\w[\w.-]{0,127}$/.test(tag))) throw invalid('the tag is not valid');
  return { kind, image: `${kind.image}:${tag ?? kind.tag}` };
}
