import type { Endpoint } from '../client.js';
import type { Queue, Registry } from '../queue.js';
import { connectValkey, connectValkeyRegistry } from './valkey.js';

// A kind of store: the image and tag the coordinator runs, the port that image listens on, and how to connect to a
// queue in it, and to the registry of a coordinator's queues, waiting until it answers.
export interface StoreKind {
  name: string;
  image: string;
  tag: string;
  port: number;
  connect(endpoint: Endpoint, name: string, timeoutMs: number): Promise<Queue>;
  registry(endpoint: Endpoint, id: string, timeoutMs: number): Promise<Registry>;
}

export const STORES: Record<string, StoreKind> = {
  valkey: {
    name: 'valkey',
    image: 'valkey/valkey',
    tag: '9.2-alpine',
    port: 6379,
    connect: connectValkey,
    registry: connectValkeyRegistry,
  },
};

const KINDS = Object.keys(STORES).join(', ');

function lookup(name: string): StoreKind | undefined {
  return Object.hasOwn(STORES, name) ? STORES[name] : undefined;
}

// Finds a kind of store by name, such as the one in the endpoint that the coordinator publishes.
export function findStore(name: string): StoreKind {
  const kind = lookup(name);
  if (!kind) throw new Error(`bored-ci has no store named "${name}"; the stores are ${KINDS}.`);
  return kind;
}

// The store input: a kind, and the image to run for it.
export interface StoreSpec {
  kind: StoreKind;
  image: string;
}

// Reads the store input: a kind such as `valkey`, a kind and a tag of its image such as `valkey:8.1`, or a kind and
// another image for it, such as `valkey=ghcr.io/valkey-io/valkey:9.2`, for a registry other than Docker Hub.
export function parseStore(value: string): StoreSpec {
  const invalid = (reason: string) =>
    new Error(`Input store must be a kind, kind:tag or kind=image, not "${value}"; ${reason}.`);
  const trimmed = value.trim();
  const equals = trimmed.indexOf('=');
  const [name = '', tag, ...rest] = (equals < 0 ? trimmed : trimmed.slice(0, equals)).split(':');
  const kind = lookup(name);
  if (!kind) throw invalid(`the kinds are ${KINDS}`);
  if (equals >= 0) {
    const image = trimmed.slice(equals + 1);
    // A registry, a path, and a tag or a digest, which never start with a dash, as an option of docker would.
    if (tag !== undefined || !/^[a-zA-Z0-9][\w.:/@-]{0,254}$/.test(image)) throw invalid('the image is not valid');
    return { kind, image };
  }
  // Docker tags are up to 128 letters, digits, underscores, periods and dashes, not starting with a period or dash.
  if (tag !== undefined && (rest.length > 0 || !/^\w[\w.-]{0,127}$/.test(tag))) throw invalid('the tag is not valid');
  return { kind, image: `${kind.image}:${tag ?? kind.tag}` };
}
