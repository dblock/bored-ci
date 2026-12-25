import type { Endpoint } from '../util.js';
import type { Queue, Registry, WorkerQueue, WorkerRegistry } from '../queue.js';
import { MemoryQueue, MemoryRegistry } from './memory.js';
import { connectValkey, connectValkeyRegistry } from './valkey.js';
import { connectWire, connectWireRegistry, serveWire, type WireServer } from './wire.js';

// A kind of store: the image and tag the coordinator runs, the port that image listens on, and how to connect to a
// queue in it, and to the registry of a coordinator's queues, waiting until it answers. A kind without an image runs
// no container: it keeps its queues in the coordinator's process, at no address.
export interface StoreKind {
  name: string;
  image?: string;
  tag?: string;
  port?: number;
  connect(endpoint: Endpoint, name: string, timeoutMs: number): Promise<Queue>;
  registry(endpoint: Endpoint, id: string, timeoutMs: number): Promise<Registry>;
  // How a worker reaches a queue and the registry at the address that the channel gives it.
  worker(endpoint: Endpoint, name: string, timeoutMs: number): Promise<WorkerQueue>;
  workerRegistry(endpoint: Endpoint, id: string, timeoutMs: number): Promise<WorkerRegistry>;
  // Serves a store that runs no container on a local port, for the gate and the tunnel to lead to.
  serve?(port?: number): Promise<WireServer>;
}

// The address of a store that has none, since it is in the coordinator's process.
export const IN_PROCESS: Endpoint = { host: 'memory', port: 0 };

// The store in the memory of the coordinator's process, with queues and registries of its own, which every connection
// with the same name shares. Only that process reaches them, so workers do through the run's artifacts, or through a
// tunnel to the port where the coordinator serves them, with the calls of src/stores/wire.ts.
export function memoryStore(): StoreKind {
  const queues = new Map<string, MemoryQueue>();
  const registries = new Map<string, MemoryRegistry>();
  const shared = <T>(all: Map<string, T>, name: string, create: () => T): T => {
    const found = all.get(name) ?? create();
    all.set(name, found);
    return found;
  };
  const connect = async (_: Endpoint, name: string) => shared(queues, name, () => new MemoryQueue());
  const registry = async (_: Endpoint, id: string) => shared(registries, id, () => new MemoryRegistry());
  return {
    name: 'memory',
    connect,
    registry,
    worker: connectWire,
    workerRegistry: connectWireRegistry,
    serve: (port = 0) =>
      serveWire(port, { queue: (name) => connect(IN_PROCESS, name), registry: (id) => registry(IN_PROCESS, id) }),
  };
}

export const STORES: Record<string, StoreKind> = {
  valkey: {
    name: 'valkey',
    image: 'valkey/valkey',
    tag: '9.2-alpine',
    port: 6379,
    connect: connectValkey,
    registry: connectValkeyRegistry,
    worker: connectValkey,
    workerRegistry: connectValkeyRegistry,
  },
  memory: memoryStore(),
};

const KINDS = Object.keys(STORES).join(', ');

// Each coordinator has a memory store of its own, so that none finds the queues of another in its process.
function lookup(name: string): StoreKind | undefined {
  const kind = Object.hasOwn(STORES, name) ? STORES[name] : undefined;
  return kind?.image === undefined && kind !== undefined ? memoryStore() : kind;
}

// Finds a kind of store by name, such as the one in the endpoint that the coordinator publishes.
export function findStore(name: string): StoreKind {
  const kind = lookup(name);
  if (!kind) throw new Error(`bored-ci has no store named "${name}"; the stores are ${KINDS}.`);
  return kind;
}

// The store input: a kind, and the image to run for it, if it runs one.
export interface StoreSpec {
  kind: StoreKind;
  image?: string;
}

// Reads the store input: a kind such as `valkey` or `memory`, a kind and a tag of its image such as `valkey:8.1`, or a
// kind and another image for it, such as `valkey=ghcr.io/valkey-io/valkey:9.2`, for a registry other than Docker Hub.
export function parseStore(value: string): StoreSpec {
  const invalid = (reason: string) =>
    new Error(`Input store must be a kind, kind:tag or kind=image, not "${value}"; ${reason}.`);
  const trimmed = value.trim();
  const equals = trimmed.indexOf('=');
  const [name = '', tag, ...rest] = (equals < 0 ? trimmed : trimmed.slice(0, equals)).split(':');
  const kind = lookup(name);
  if (!kind) throw invalid(`the kinds are ${KINDS}`);
  if (kind.image === undefined) {
    if (equals >= 0 || tag !== undefined) throw invalid(`the ${kind.name} store runs no image`);
    return { kind };
  }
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
